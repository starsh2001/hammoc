## 2. Chat

The chat interface is the core of Hammoc. It provides a rich, real-time conversation experience with Claude.

### 2.1 Sending Messages

- Type your message in the input area at the bottom
- **Desktop**: Press `Enter` to send, `Shift+Enter` for a new line
- **Mobile**: Press `Enter` for a new line, tap the send button to send
- The input area auto-expands as you type

### 2.2 Streaming Responses

Claude's responses stream in real-time, character by character. You'll see:

- **Text content** — Rendered as markdown as it arrives
- **Tool calls** — Shown as expandable cards with tool name, inputs, and results
- **Thinking blocks** — Claude's extended reasoning displayed in collapsible sections
- **Timestamps** — Each message shows a relative timestamp (e.g., "2 hours ago")
- **Copy button** — Click the copy icon on any message to copy its content to the clipboard
- **Scroll to bottom** — When scrolled up, a down-arrow button appears to jump back to the latest message
- **Turn grouping** — When one response arrives as several fragments (text, tool calls, more text), the fragments are grouped tightly together as a single turn instead of rendering as widely-spaced separate messages

**Long conversations:**

- **Opens at the latest messages** — A session opens with its most recent messages (up to 50) instead of the whole history, so even very long conversations open quickly
- **Earlier messages load as you scroll up** — Reach the top of the message list and the previous page attaches automatically; a **"Load more messages"** button at the top of the list does the same thing
- **Your place is kept** — While earlier messages are added above, the message you were reading stays where it was on screen; the view does not jump to the bottom
- **Stays fast at any length** — Only the messages near the screen are kept on the page, so scrolling and streaming stay smooth however long the conversation grows
- **Quick to reopen** — For a Claude conversation whose record is 8 MB or larger, the server keeps a copy of what it already read (in a `history-cache` folder next to the record, §16.10), so reopening it — even after a server restart — and ending a turn read only what was added since. The first time such a conversation is opened, the whole record is read once. The copy is checked against the record each time and rebuilt when anything differs; deleting it is harmless
- **While it loads** — A conversation shows a loading screen until its history arrives; the **new session** screen appears only when the server says the conversation has no messages, or for a session you just created. A turn already running in it shows under the loading screen. Reading a very large record can take a while: as long as the server reports progress, the screen keeps waiting instead of showing an error

### 2.3 Markdown & Code Blocks

Messages support full GitHub-flavored markdown:

- Headers, bold, italic, strikethrough
- Ordered and unordered lists
- Tables
- Blockquotes
- Links — web links open in a new tab; links to files and folders open inside Hammoc (below)
- Inline code and fenced code blocks

**HTML support:**
- Inline HTML tags are rendered alongside markdown (e.g., `<div>`, `<span>`, `<table>`)
- Dangerous elements (`<script>`, `<iframe>`, `<style>`, event handlers) are automatically stripped for XSS protection

**Relative path resolution:**
- File links and image references in markdown resolve relative to the source file's directory
- Parent traversal (`../`) is supported (e.g., `../../config.json` navigates up two levels)
- Clicking a file link opens it where it belongs: text files in the text editor, images in the image viewer (§6.4), PDFs in the PDF viewer (§6.6), and video and audio files in the media player, which starts playing right away (§6.7)
- **Folder links** — A link to a folder shows that folder instead of failing as a file. In an ordinary project conversation the quick panel's Files tab opens with the folder expanded, highlighted and scrolled into view; elsewhere (a Hami conversation, project screens, a folder of another project) the project's Files tab opens at that folder (the List view expands and highlights it, the Grid view goes into it). A link ending in `/` is always a folder; a name without an extension (`src/utils`, `Makefile`) is checked with the server when you click it, and opens as a file if it is one
- **Every common link shape works** — relative (`a/b`, `./a`, `a\b`, `../x`), Windows absolute (`D:/x`, `D:\x`, `/D:/x`), Unix absolute, `~/x` (your home folder), and `file:` URLs, with or without a trailing slash or backslash, all open the same target. A path inside another registered project opens in that project; a file of the current project named by its absolute path opens as a project file, so it can be saved. A folder outside every project shows a notice ("This folder is outside every project…") instead of an editor error
- **Network share links** (`\\server\share\…`, `//server/share/…`) are not opened: reaching a share can send this computer's Windows sign-in to that server. A notice says so — or, with **Open past security blocks after a warning** on (the default, §13.28), a warning dialog lets you open that one path anyway (**Open anyway (I understand the risk)**); the permission lasts about 15 minutes
- An image that cannot load — an external address, or a file that does not exist — shows a small broken-image icon with its alt text (tooltip "Image failed to load") instead of disappearing. External images (`http`/`https`) are blocked because loading one tells that site you are viewing it; with the warning switch on (§13.28), a **Show external image** button appears in place of the broken one, and after a warning Hammoc's server fetches the image for you (image files only, up to 20 MB; SVG is not relayed)

**Code blocks** have:
- Language-specific syntax highlighting
- Copy button (top-right corner)
- File reference links that open directly in the editor

**Mermaid diagrams:**
- Code blocks tagged `mermaid` get a **"View diagram"** button in the block header
- Clicking it renders the diagram in a fullscreen viewer with zoom controls (25%–400%), a fit-reset button, and `Escape` / X to close
- The diagram engine loads on demand the first time you open a diagram, so it adds nothing to normal page loads

### 2.4 Attachments (Images & PDFs)

Attach images or PDF documents to your messages for Claude to analyze:

- Click the attachment button (paperclip icon) in the input area
- Drag and drop files directly onto the input area
- Paste from clipboard (`Ctrl+V` / `Cmd+V`). When the clipboard holds text alongside a picture (as copies from Excel, Word or PowerPoint often do), the text is pasted at the cursor and the picture is attached; a picture-only paste just attaches
- Supported formats: PNG, JPEG, GIF, WebP images, PDF documents (Claude sessions only — Codex blocks PDFs, §2.27), and text/code files (Markdown, JSON, YAML, source code, logs, dotfiles such as `.gitignore`, …)
- A text file is read as UTF-8 (EUC-KR as a fallback); a file that looks binary is refused. Text files are saved into the project's `.hammoc/uploads/` folder and the engine reads them from there, so they do not fill the context window; in the sent message they show as a file chip
- Limits: **5 attachments per message** (images and PDFs combined), 10MB per image, 20MB per PDF, and 20MB combined per message
- While a file is still being read, the send button stays disabled and Enter does nothing — an attachment always goes with the message you send, never the next one
- Text is optional when something is attached — a screenshot alone can be sent. A conversation started that way is listed in the session list under its attachment names (images in it are named `image-1`, `image-2`, … once the conversation record is read back)
- Attachments preview in the input area before sending — images as thumbnails, PDFs as a file chip with name and size
- Sent images display as clickable thumbnails above the message text. Clicking a thumbnail opens the full image viewer with multi-image navigation (see §6.4)
- Sent PDFs display as a file chip (icon + filename). The chip is informational only — it is not yet clickable

### 2.5 Tool Call Visualization

When Claude uses tools (reading files, editing code, running commands), each tool call is shown as a card:

- **Tool name** — e.g., Read, Edit, Bash, Grep
- **Input parameters** — What was passed to the tool
- **Status indicator** — Running (spinner), completed (checkmark), failed (X), denied (shield icon). A call the conversation record holds no result for — the engine stopped before the tool finished — is not shown as completed: it reads **No result** (grey dashed circle), or running while that conversation has a turn in progress
- **Execution time** — How long the tool took
- **Result** — Expandable section showing tool output
- **File paths** — Toggle between short and full path display

**Hide intermediate steps** — A chat-header toggle (a button on desktop; a checkable item in the ⋮ overflow menu on mobile) leaves tool cards, thinking blocks and task notices out of the message list, so a session reads as the conversation alone. Your messages, the assistant's text, questions put to you, a plan waiting for approval, a tool call still waiting for permission, and status lines stay visible. Toggling keeps your reading position, and the choice is remembered on this device.

### 2.6 Task Notifications

When Claude runs background tasks (e.g., Agent sub-tasks), a notification card appears in the message stream upon completion:

- **Status indicators** — Completed (green checkmark), Failed (red alert), Stopped (bell icon)
- **Summary text** — Brief description of the task outcome. A long summary (an agent's final report) collapses into a box with a one-line preview; expand it to read the report rendered as markdown. On such a card the **Go to agent card** button does the scrolling described below
- **Clickable** — When linked to a tool call, clicking the card scrolls to the associated tool card (Agent, background Bash, …) and highlights it briefly. If that card is in an earlier part of a long conversation that has not loaded yet, the earlier messages up to it load first

**Runner watch reports** — When a conversation asked to be told about script runs (`hammoc_runner_wait`, §17.8), the server's report arrives as a message to the AI, not something you typed. It shows as a single row — **Runner watch report · all N settled**, or **watch expired · M of N settled** when the watch ran out first — instead of a full-width message bubble. Click the row to read the full report, with the usual message actions.

### 2.7 Diff Viewer

When Claude modifies files, a diff viewer shows the changes:

- **Side-by-side mode** — Before and after comparison (wide screens)
- **Inline mode** — Unified diff view (narrow screens or mobile)
- **Syntax highlighting** — Language-aware coloring
- **Diff navigation** — `F7` next change, `Shift+F7` previous change
- **Large file handling** — Very large files are handled with optimized rendering
- **Responsive layout** — Automatically switches between side-by-side and inline modes based on screen width (768px breakpoint)
- **Manual layout toggle** — A toggle button in the viewer header (Columns2 / Rows2 icon) lets you force side-by-side or inline. The choice is persisted per user and overrides the responsive default until reset

### 2.8 Permission Requests

Depending on your permission mode, Claude may ask for approval before modifying files:

- **Approve** — Allow the change
- **Reject** — Block the change. The turn stops there and the partial answer is kept — on every engine there is no reject-and-continue
- View the diff before deciding
- See the list of requested permissions

**Changing the mode mid-answer** — Narrowing the permission mode (e.g., Bypass → Ask) applies at once, even to the answer in progress. A wider pick the running engine refuses — typically raising to Bypass — leaves that answer to finish in its current mode, and a toast names that mode; your pick applies from your next message. When you cycle the mode button or `Shift+Tab` through several modes, a widening step (and entering or leaving Plan) applies only once you pause on it for under a second, so the modes you pass through never take effect.

**Question cards** — When Claude asks you to choose (`AskUserQuestion`), a plain question answers the moment you click an option. **Other...** lets you type an answer of your own instead; on a question that takes several answers (checkboxes) it opens a field whose text is sent together with the options you ticked when you press **Submit** (or Enter, for a single question) — on every engine, including the CLI engine. When the options carry previews — a mockup, a code snippet or a config example Claude attached so you can compare them — each of those options gets a **Preview** toggle at its right edge. The toggle opens the preview right under the option and closes it again; it never answers, and you can open several at once. Clicking the option itself still answers as usual. Previews that rely on their columns (boxes, aligned text, indented trees) are shown exactly as written on a monospace grid, with Korean, Chinese and Japanese characters taking two cells as in a terminal; the rest is rendered as markdown, with code blocks highlighted. Once answered, the card keeps the preview of what you picked.

### 2.9 Prompt Chaining

Queue multiple prompts for sequential execution. Chain state is managed server-side, enabling multi-browser sync and background execution.

1. Toggle **chain mode** ON with the chain button (link icon) in the control row under the input — after the permission-mode, model and agent controls (on Codex, after the approval, model and sandbox controls). While it is on, the button is violet and shows how many prompts are waiting. Holding `Ctrl` turns chain mode on only while the key is held
2. With chain mode on, the send button becomes a violet **+** (**"Add to chain"**) and everything you send goes through the chain
3. While the engine is responding, an empty input shows the **Stop** button in that place; type the next prompt (or attach something) and it turns back into **Add to chain** — send it and it enters the chain
4. Up to **50** prompts can be queued by default (configurable in Settings › Global Settings, 1–500)
5. A **violet banner** shows the chain status:
   - **Collapsed mode** — First prompt preview + "+N" count indicator
   - **Expanded mode** — Full list with individual **Remove** buttons (expand with the chevron when 2+ items are listed, or whenever the chain is stopped)
   - **Drag-and-drop reorder** — In the expanded list, grab the grip handle (GripVertical icon) on the left of any pending item to drag it up or down. Items that are actively sending show a spinner instead of a grip and cannot be moved
   - **Failed items** — A prompt that could not be sent (retries used up, or a failure after it had used a tool) stays in the banner after the waiting ones, marked in red as **Failed** with its retry count; while waiting items lead the collapsed row, a red "N failed" count shows beside them, and the banner stays even when only failures are left. **Send again** (the circular-arrow button on a failed item) puts it back at the end of the queue with its text and attachments — attachments included, since the failure record keeps them — under the current permission mode and model (in a stopped chain it goes to the **front** instead — see below). Remove one with its **Remove** button, or clear everything (failures included) with **Cancel all**
   - **Stopped chain** — When a prompt fails for good while other prompts wait behind it, the chain **stops** instead of sending them: the next prompts were usually written on the failed one's result ("implement X", then "test and commit"), so running them on a missing result could commit half-done work. The same happens when the turn you sent directly fails (or times out) while prompts you queued during it wait, and when a failed prompt went on to the other engine's conversation (it did not run here). The collapsed row then reads **"Stopped: the item before failed"** (or **"…the turn before failed"**) with two buttons: **Continue** sends the waiting prompts on, leaving the failed one as a failure; **Send the failed item again** (shown when there is one to send) puts it at the front of the queue and goes on from there. Removing every waiting prompt, **Cancel all** or **Stop** also clears the stop. A stop is not caused by your own Stop or by removing the running prompt — those are your decision — and a prompt you queue after a failure that left nothing waiting goes out as usual. Every open tab shows the same stop
   - **Attachments** — An item that carries attachments shows a paperclip with their count; an item of attachments with no text is labelled by that count
   - **Cancel all** — Clear the entire chain
6. Each prompt auto-executes when the previous one completes

**Server-side features:**
- **Multi-browser sync** — Chain state is synchronized across all browser tabs/windows
- **Background execution** — Chain continues running even if all browsers are closed
- **Auto-retry** — Failed items are automatically retried before being marked as failed — but only after a temporary failure (an overloaded or failing server, a network drop, an engine that died without answering). A failure that would only happen again — an unknown model, an invalid or too-long request, a sign-in or account problem, a usage limit, an engine that refused to start, a send refused before it began — marks the item failed on its first attempt, so the conversation does not collect the same message and error answer several times; fix the cause and send it again from the queue panel. An attempt that had already used a tool before it failed is not retried either — the message may have partly acted (files written, commands run) — so the item is marked failed right away and you decide whether to send it again. Once an item is marked failed with prompts still waiting behind it, the chain stops (see **Stopped chain** above). With usage-limit auto-resume turned on (§13), the continuation booked for after the reset runs through the stop on its own — that is what turning it on asks for — and when it succeeds the chain goes on

### 2.9.1 Mid-turn Steering

With chain mode **OFF**, you can steer a response that is already streaming — the same idiom as Claude Desktop and the Claude Code CLI:

1. While Claude is responding, the empty input says so ("Send now to steer the turn in progress..."). Just start typing — the stop button morphs back into a **send button** ("Steer the running turn"); clear the text and it becomes the stop button again
2. Send (button or `Enter`) — the message is injected **into the running turn**, not queued as a new one; the model folds it in at its next generation boundary (between tool calls). When there is no such boundary left — plain text generation, a running `/compact`, the very end of the reply — Claude answers it right after, and that answer still streams live **inside the same turn**: the session stays "responding" until your steered message has been handled
3. Your message appears as a user bubble **inside the streaming area**, at the point it was injected — on every viewing tab

Notes:
- Works on Claude (SDK engine) and Codex sessions; the Claude CLI engine keeps the stop-only behavior
- Attachments can't ride a steer — stage them for the next turn instead
- If the turn ends (or can't accept the injection) in the instant you press send, the message is **not lost**: it automatically falls back to the prompt chain (next turn) or a plain send. A message you send while prompts are still waiting in the chain (in the moment between one turn's end and the next prompt) goes behind them, so prompts run in the order you sent them — unless the chain is stopped on a failure (§2.9 **Stopped chain**), in which case your new message goes out at once
- If you press **stop** before Claude has picked up a steered message (Claude sessions), that message is **not run** — stop means stop. Its bubble dims with a "Not processed" label, a card after the stop notice lists the unprocessed text, and on the tab that sent it the text is **returned to the input box** (added after a blank line if you have already started typing, and kept as your draft) so you can send it again in one step. Other viewing tabs see the card only. A message Claude had already picked up is stopped like any other part of the turn
- If Claude picks up a steered message but then sends nothing back for 30 seconds — no reply, no "retrying" notice (Claude sessions) — the turn ends with the answer it had, followed by an error card saying the engine took your message without answering it. The message is already in the conversation, so it is **not** returned to the input box (sending it again would put it there twice) — ask again if you still need an answer
- Chain mode takes priority: with chain mode ON, sending during streaming still adds to the chain (§2.9)
- An automatic reply from a script run can be steered the same way. Your message goes in right away, and the run stops after that step so its result never reaches the script mixed with your message; when you resume, the run asks again in the same conversation (§17.4)

### 2.10 Context Usage

Monitor token usage in real-time:

- **Usage donut** — Visual indicator showing used/limit tokens and percentage
- **Cost display** — Estimated cost for the session
- **Cache tokens** — Cache creation and read token counts
- **Rate limit dots** — utilization indicators in the input area, matched to the session's engine: Claude sessions show the subscription 5h/7d dots (when a window is fully used and extra-usage credits are enabled, the indicator alternates every few seconds with your remaining **credit balance** — see §13.14); Codex sessions show the ChatGPT subscription's own usage dots, fed live by each turn (they stay empty until the first observation — Hammoc never shows a stored value it can't vouch for). Hover (or tap, on touch screens) the dots for each window's percentage and reset time plus **Last checked: HH:MM**. When Hammoc cannot check Claude usage for now, the dots fade but keep their last values, and the tooltip says the numbers may be out of date (and, while checks are paused, when the next check is due). Codex dots show when their numbers arrived and never fade
- **Color thresholds** — Green (normal), Yellow (moderate), Red (high usage)
- **Context compaction** — Click the usage donut to trigger compaction, which summarizes the conversation to free up context space. At critical usage levels, clicking instead creates a new session
- **Auto-compact on overflow** — When message history hits the context window limit, Hammoc automatically compacts the context and retries the message instead of losing the session. A master switch in Advanced Settings (see §13.18) lets you disable auto-compaction entirely and manage compaction manually instead

### 2.11 Aborting Responses

Stop Claude mid-response:

- Click the **Stop** button (appears during streaming)
- Press `ESC` key — while a palette, menu or dialog is open, `ESC` only closes it and the response keeps going. The quick panel beside the chat on a PC does not take it: with focus in the input, `ESC` stops the response even while that panel is open
- Press `Ctrl+C` / `Cmd+C` when no text is selected (in the input or on the page) — with a selection it copies as usual

What was written before the stop stays in the conversation, followed by a red divider. The tab that stopped it reads "Response was canceled by user."; after a refresh, on another device or in another tab, the same place reads "Response was interrupted." — or "canceled by user" when Hammoc knows a person stopped it (a timeout leaves the same mark as a stop). This holds for Claude and Codex conversations.

### 2.12 Prompt History

Navigate through your previous inputs:

- Press `↑` (Up arrow) to recall the previous prompt — with the cursor at the very start of the input (or an empty input), so arrows still move between the lines of your own text
- While stepping through recalled prompts, each `↑` goes one older from anywhere on the first line, and `↓` (Down arrow) goes forward from anywhere on the last line (past the newest, your earlier input comes back). A multi-line prompt moves line by line first. Editing a recalled prompt ends the stepping
- History is per-session
- **On touch devices** — Swipe up on the empty input field to open the prompt history list above it. Tap an entry to fill the input (it is not sent automatically). Dismiss by tapping the input again, the ✕ button in the list header, tapping outside, or just starting to type

### 2.13 Voice Input (Speech Recognition)

Dictate messages using your browser's built-in speech recognition:

- **Microphone button** — Located inside the chat input area (right side). Only shown when the browser supports the Web Speech API (Chrome, Edge, Safari)
- **Toggle** — Click the mic button to start/stop listening
- **Visual indicator** — Green indicator while actively listening
- **Language-aware** — Automatically matches the app's language setting (English, Korean, Chinese, Japanese, Spanish, Portuguese)
- Recognized text is added to the current input without replacing existing text
- **Auto-stop** — Voice recognition stops automatically when sending a message or when the session becomes locked
- **Error handling** — Toast notification shown if microphone access is denied or recognition fails

### 2.14 Extended Thinking

When Claude uses extended thinking, the reasoning is shown in a collapsible block:

- Click to expand/collapse
- Thinking content is visually distinct from the main response
- Useful for understanding Claude's decision-making process

### 2.15 Model Selector

The model selector button is located in the chat input toolbar. The button shows the model family (Opus, Sonnet, Haiku, Fable) with its version number underneath (e.g., "Opus" / "5.5"). On Default it names the model that default actually runs (a chip icon while that is not known yet). Click to open a dropdown for choosing a different model and adjusting thinking effort.

**Per-session memory** — A model or thinking-effort level you pick explicitly inside a session sticks to that session: reopening the session (or refreshing the page) restores your pick, and the next send keeps using it. Sessions where you never picked anything stay on "Default" and keep following the default chain (project Model Override → global Claude Default Model), including later changes to those settings. Picking "Default" again and sending a message returns that setting to Default — the earlier pick is forgotten, that message already runs on the default chain, and reopening the session shows Default. Turns Hammoc starts on its own (a scheduled prompt, a script run, a message pushed by a tool, the usage-limit auto-resume) carry no pick and keep running on the session's remembered one. This mirrors how Codex sessions restore their model and reasoning level (§2.27).

**1M context window** — For models that support a 1-million-token context window, a **"1M context"** toggle appears near the top of the dropdown:

- **Opus 5.6 / Opus 5.5 / Opus 5 / Opus 4.8 / Opus 4.7 / Opus 4.6 / Sonnet 5.6 / Sonnet 5.5 / Sonnet 5 / Haiku 5.5** — Locked on. Their 1M window is included with your Max subscription at no extra cost, so it is always engaged and cannot be switched off (the toggle shows "Included with Max").
- **Sonnet 4.6** — Off by default. Its 1M window bills to usage credits rather than your subscription, so you opt in explicitly. The toggle shows a "Requires usage credits" hint that turns amber once enabled. Left off, Sonnet 4.6 runs at the standard 200K context window.
- **Opus / Sonnet / Haiku (the "Latest" aliases)** — Locked on, like the models they resolve to. Hammoc pins the engine to an exact version, so `Opus` means Opus 5.6, `Sonnet` means Sonnet 5.6 and `Haiku` means Haiku 5.5 — picking the alias gives you the same 1M window as picking the model by name.
- **Fable 5.2 / Fable 5.1 / Fable 5** — No toggle at all. Mythos-class models always run at 1M, so the window is not user-toggleable. Whether they bill to your plan or to usage credits depends on your subscription (see §13.3).

The toggle only appears for 1M-capable models; every other model uses its native context window and shows no toggle.

### 2.16 Thinking Effort

Control how much Claude "thinks" before responding. The intensity bar appears inside the model selector dropdown. The number of bars depends on the selected model:

- **Low / Medium / High** — 3 levels, available for all models
- **Max** — added for Opus 4.6 and Sonnet 4.6 (4 bars: Low, Medium, High, Max)
- **XHigh + Max** — **Opus 4.7+**, **Opus 5.6/5.5/5**, **Sonnet 5.6/5.5/5**, **Haiku 5.5**, **Fable** and the "Latest" aliases show 5 bars: Low, Medium, High, XHigh, Max (the default effort is XHigh only on Opus 4.7; Opus 5.6, Opus 5.5, Sonnet 5.6, Sonnet 5.5, Haiku 5.5, and Fable 5.2 default to Medium, and the other models to High)

Behavior:

- Click the currently active level again to reset to default
- Can be changed while Claude is responding; the new level applies from the next message
- If you switch to a model that doesn't support the current level (e.g., XHigh → model without XHigh, or Max → model without Max), the effort resets to Default (the bars show the new model's default level)
- With the model on **Default**, the bars follow the model a turn will actually run on — even before Claude has answered once in the conversation: the global or project default model if one is set, otherwise the model Claude reported for this conversation, otherwise the one the engine's environment or settings name (`ANTHROPIC_MODEL`, a `model` in Claude's settings files, `ANTHROPIC_DEFAULT_MODEL`). With none of those, the engine runs its own default — a Claude 5 model — so all five levels show and the default hint reads Medium. With a project or global default thinking effort set, a message sent on Default runs at that level, and the hint shows it ("Default (Low)", say — clamped to High on a model that lacks the level). A saved Max or XHigh is kept until a model that does not support it is named, then reset

The default thinking effort for new sessions can be configured in Settings › Global Settings › Claude Global Settings (§13.10) and overridden per project in Project Settings (§5.3).

### 2.17 Message Actions

Each message has an action bar that appears at its bottom-right corner. Available actions depend on the message type:

**On all messages:**
- **Copy** — Copy the message text to clipboard

**On user messages:**
- **Edit** — Open an inline editor to modify the message (see §2.18)
- **Summarize & Continue** — Generate an AI summary of the conversation after that point and continue from it (see §2.19)
- **Rewind Code** — Restore the codebase to the state it was in when this message was sent (see §2.20)

**On assistant messages:**
- **Fork** — Create a new session branching from this response (see §2.21)

Edit and Summarize & Continue are not offered on the conversation's first message, and Edit is hidden in a conversation a script run is using (§17.4).

All action buttons except Copy are disabled during streaming, and while another action (edit, rewind, summarize) is in progress. Actions are also disabled when viewing an old branch or in branch viewer mode (see §2.23).

### 2.18 Message Edit

Edit a previously sent user message to explore a different conversation path:

1. Click the **Edit** button (pencil icon) on a user message
2. The message transforms into an editable textarea with the original text
3. Modify the text, then:
   - **Accept** (checkmark button or `Ctrl+Enter`) — Send the edited message. Claude responds to the new version, creating a new conversation branch
   - **Cancel** (X button or `Escape`) — Discard changes
4. Empty messages cannot be submitted

After editing, the chat continues on the new branch; browse the original and edited branches in the Branch Viewer (see §2.22, §2.23).

### 2.19 Summarize & Continue

Compress a long conversation into a summary to free up context space while continuing the session:

1. Click the **Summarize & Continue** button (sparkles icon) on a user message
2. AI generates a summary of the conversation **after** that point — what followed the message on the branch you are viewing (spinner shown during generation). The summary covers the AI's tool work too — commands it ran, files it read or changed, questions it asked and the answers you chose — each shortened (images are left out)
3. To cancel mid-generation, click the button again (shows X on hover)
4. When complete, the inline edit form opens with the generated summary pre-filled. It starts with a fixed header saying it is the summary of what followed this point and that those messages are replaced by it, so the AI on the new branch reads it as what already happened
5. Review, edit if needed, then **Accept** to continue with the summary (it replaces the message on a new branch, as an edit does) or **Cancel** to discard

### 2.20 Code Rewind

Revert project files to a previous state in the conversation:

1. Click the **Rewind Code** button (undo icon) on a user message
2. A dry-run preview shows how many files will change (insertions/deletions count)
3. Review the file list and click **Rewind** to confirm, or **Cancel** to abort
4. On success, a toast confirms the number of files restored. If some tracked files could not be put back safely — a symbolic or hard link was found at their path, or their parent folder had moved — a warning toast says how many of them were left as they are; if none could be put back, an error toast says nothing was rewound

If no checkpoint is available for that message, or the code is already at that state, an error message is shown.

### 2.21 Session Fork

Branch into a completely new session from any assistant response:

1. Click the **Fork** button (git-fork icon) on an assistant message
2. A dialog appears with an optional message field (defaults to "Continue from here")
3. Click **Fork** to create the new session
4. The new session starts with the full conversation history up to that point, plus your fork message
5. You are automatically navigated to the new session

The original session remains unchanged.

### 2.22 Conversation Branching

When you edit a message, the conversation splits into branches. The chat always continues on the newest branch; to browse the others, open the Branch Viewer (§2.23), where branch pagination controls appear at the bottom-left of user messages that have multiple branches:

- **← / →** arrows to navigate between branches
- **"X / Y"** indicator showing current branch number and total count
- Keyboard: **Left/Right arrow keys** to navigate (when the pagination is focused)
- Navigation is disabled during streaming

Switching branches replaces all messages from that point forward with the selected branch's history.

### 2.23 Branch Viewer

Browse all conversation branches in a read-only mode:

1. Click the **branch history button** (git-branch icon) in the chat header — only visible when the session has branches
2. The chat enters read-only mode:
   - Branch pagination controls become active at every branch point
   - Navigate freely between branches using ← / → arrows
   - Compaction dividers also get ← / → so you can step back to the conversation before a compaction
   - The input area shows "Branch viewer mode (read-only)"
   - All message actions (edit, rewind, summarize, fork) are disabled
3. Click **"Exit branch viewer"** in the header to return to the active conversation

### 2.24 Max Budget Warning Banner

When the **Max Budget (USD)** advanced setting (see §13.18) is configured, a sticky banner appears at the top of the chat area once the session cost approaches the limit:

- **Yellow warning** (80% threshold) — "Budget warning: $X.XXXX / $Y.YYYY used (ZZ%) — approaching Max Budget limit."
- **Red critical warning** (95% threshold) — "Budget critical: $X.XXXX / $Y.YYYY used (ZZ%) — once the limit is exceeded, the turn stops after the current response finishes (a single response can go past the limit)."
- Cost is shown to 4 decimal places
- The banner is informational. The cost is only known when a response finishes, so the banner first appears after a response, not while it is streaming
- Once the limit is actually crossed the engine stops the turn with a `max budget usd` error — but only after the current response has finished. A response is never cut off midway, so a single long response can cost several times the limit; in a turn that uses tools, the turn stops before the next tool call

The banner disappears automatically once the running cost falls back below the warning threshold (for example, after starting a new session).

### 2.25 Background Task Wait Card

When Claude launches background tasks (e.g., background `Agent` sub-tasks), an amber notification card appears below the message stream showing:

- **Elapsed timer** — A running clock (mm:ss) counting how long the background work has been running
- **Pending count** — Number of background tasks still in progress
- **Stop button** — Appears after 60 seconds to let you abort if something seems stuck
- **Stuck warning** — If the background tasks show no sign of life for a while (Settings › Global Settings › Claude Global Settings › **Background stale warning**, default 10 min) the card turns red ("may be stuck") and the Stop button is always shown. After **Background watchdog** (default 120 min) with no activity, the server ends the turn by itself; any activity resets both timers

The card disappears automatically once all background tasks complete.

Stopping the answer (this card's button or the chat's Stop) ends the turn without waiting for the tasks; the tasks it leaves running stay listed in the background-task bar above the input. When one of them finishes, Claude may answer its result on its own: that answer then appears in the conversation as a turn in progress, live and without a reload, and you can stop it like any turn. A message you send meanwhile is queued and goes out once it ends.

### 2.26 Input Drafts

Text you type in the chat input but haven't sent is kept as a per-session draft:

- Switching to another session, navigating to other tabs, or closing the browser does not lose it — the draft is restored when you return to that session
- The draft is cleared the moment the message is sent
- Drafts are saved on the server, so they also follow you to another browser or device
- A draft typed in a new session you haven't sent yet is kept per project and comes back the next time you open a new session in that project; the first send uses it up
- Only text is kept; attachments are not part of the draft

### 2.27 Codex Engine Sessions

Hammoc can run a session on **OpenAI Codex** instead of Claude. A session's engine is chosen **once, at birth**, and never changes afterward.

**Choosing the engine**

- A brand-new (empty) session shows an engine selector — **Claude / Codex** — inside the welcome area. The initially selected card follows your **default engine** setting (project override → global "Default Engine" → Claude; see §13.17). With nothing configured, Claude starts selected
- If your configured default engine is unavailable at that moment (e.g. Codex not logged in), the selector starts on the available engine instead and shows a one-line reason under the cards — never a silent switch. Your own click always overrides the seeded selection
- **Both cards are availability-gated, symmetrically.** An engine that isn't ready is disabled *before* you pick it — never a send that fails afterwards. Codex guides you with the exact install/login command (copy button included); Claude shows a **"Connect in Settings → Account"** button plus a re-check button (sign in with OAuth or add an API key there). If you somehow send to a disconnected engine anyway (say it was signed out from another tab mid-composition), the server blocks the message *before* anything is recorded and answers with the same guidance — the conversation is never polluted by a failed turn
- **Availability updates live, with no page refresh**: signing in or out of Claude in-app, switching accounts, or saving an API key flips the Claude card in every open tab immediately — the exact mirror of how Codex login/logout already propagates
- The choice is locked in by your first message: the selector disappears and the session permanently belongs to that engine. The engine never appears as a changeable control anywhere else
- Codex sessions bill your **ChatGPT subscription** (the same pool the `codex` CLI uses), not your Claude plan

**Requirements**

Codex sessions need Codex installed and signed in. Hammoc installs Codex itself — there is no terminal step:

- **Install** — where Codex is not installed (engine selector, the onboarding Codex step, Settings › Account › ChatGPT Account (Codex)), press **Install**. Hammoc downloads the Codex version it was verified against (currently 0.177.4, a download of up to about 170 MB depending on the platform) from the npm registry, checks it against the published checksum, and keeps it at `~/.hammoc/bin/codex/<version>/` on the server machine. Progress shows on screen, and the screen moves on to sign-in by itself when the install finishes. If it fails, the reason (network, checksum mismatch, disk) and a **Try again** button appear; a checksum mismatch means the downloaded file was not the official release, so check your network path (e.g. a proxy) before retrying
- **Pinned version** — Hammoc runs only this managed copy, never a `codex` on `PATH` or in the npm global folder, so Codex keeps working whatever version (if any) you have installed in a terminal. When a Hammoc update pins a newer version, Hammoc downloads it in the background at the next start for anyone who already used Codex; Codex shows **Preparing** until it is ready, and the old copy is removed afterwards
- **Terminal codex is separate** — a `codex` you install yourself for terminal use is unrelated to Hammoc and not needed. Both use the same `~/.codex` folder, so the sign-in, session history and settings are shared

When installation or sign-in is missing, the Codex option is disabled with guidance: **Install** while not installed, or a link to Settings › Account to sign in. No full page reload is needed.

**ChatGPT account connection (in-app)**

Your ChatGPT account lives in the same places your Claude account does:

- **Onboarding** — the wizard's *Connect Engines* hub shows a Codex card alongside the Claude card (see §1.3); clicking it opens the ChatGPT connect step. Codex counts as a full engine for the "at least one engine" requirement — a Codex-only setup completes onboarding without Claude
- **Settings › Account** — below the Claude account block there is a *ChatGPT Account (Codex)* section showing status (signed in / signed out / not installed — with the **Install** button), and when signed in: email, plan, auth method, the Hammoc-managed Codex version, and a **Usage** block (see below)
- **Signing in** uses Codex's *device-authorization* flow: Hammoc shows a verification link (`auth.openai.com/codex/device`) and a large one-time code (expires in 15 minutes). Open the link **on any device — including your phone** — sign in to ChatGPT there, and type the code. No browser callback ever needs to reach the server machine, which is exactly what makes this work from a remote device. The moment the login completes, every open tab unlocks Codex without a refresh
- Rotating your phone or resizing the window keeps a login in progress; leaving the login screen (Cancel, Back, or another settings area) ends that login. Claude's in-app sign-in behaves the same way (§13.14)
- **Signing out** runs `codex logout` (the CLI's own logout). It takes effect everywhere immediately — engine selector and board actions flip to "Codex unavailable" across all open tabs
- Signing in or out in an external terminal also works; Hammoc picks it up when the window regains focus

**Billing caveat (API-key mode)**: if your Codex CLI is authenticated with an OpenAI **API key** (`codex login --with-api-key`) instead of a ChatGPT account, Codex usage bills **API credits — not your ChatGPT subscription**. The Settings section shows an amber warning in that mode so the billing pool is never a surprise. Because an API key has no subscription usage windows, the **Usage** and **reset credit** blocks below are not shown in that mode.

**ChatGPT usage display (live-only)**

The Codex account section shows your ChatGPT subscription's Codex rate-limit windows with the same bars, colors, and reset times as the Claude section — so you can compare both pools in one glance and decide which engine to route work to:

- Each bar is a rolling usage window labeled by its actual duration (typically a 5-hour and/or a 7-day window — which windows appear depends on your account's current state), with the reset time underneath and the plan reported live by the server (this can differ from the cached plan in the identity rows above — the live value wins for billing questions)
- Every reading is **live**: opening the section (or pressing the refresh icon) queries the Codex CLI directly, which takes a couple of seconds — hence the spinner. Hammoc keeps **no cache** of Codex usage anywhere, so what you see is never a stale leftover; if a reading is impossible (CLI missing, signed out, or the query failed), the section says exactly why instead of showing old numbers
- During Codex sessions the same data also flows in automatically with **every turn** (that live per-turn signal is what feeds the input-area dots in all open tabs — no polling, no extra cost)

**Rate-limit reset credits**

ChatGPT accounts accrue a small stock of **reset credits** — each one clears a Codex rate-limit window immediately instead of making you wait it out. It is the same stock the `codex` CLI spends from its own `/usage` screen, shown and spendable here:

- The block shows how many credits the account **holds**. With at least one credit, you can request a reset **before reaching a usage limit**, for example before a credit expires. OpenAI decides whether there is eligible usage to reset; Hammoc does not block the request based on the applicability hint.
- Available credits are listed in expiration order, with the full date, time (including seconds), and your device's time zone. In Korea this is Korean Standard Time (UTC+9). If expiration details cannot be read, Hammoc says so while still showing the live stock and availability. The reset button lets OpenAI select which credit to consume; the list is not a credit selector.
- Spending is **two-step and irreversible**. The first click only arms a confirmation, and the server re-checks stock before sending the request. Resetting usage may also change your weekly reset schedule.
- Success is **verified, not assumed**: after spending, Hammoc re-reads the account and reports a reset only when the credit count decreased and no cap remains. A successful HTTP response with unchanged stock is not presented as a completed reset. If the request succeeds but the limit survives (a known upstream Codex defect), you are told exactly that — together with the remaining stock, since the credit may already have been consumed
- Readings are live and uncached like the usage bars, and the refresh icon updates both at once
- The block is hidden entirely in **API-key mode** — that billing path has no subscription window for a reset to act on

**Codex-native controls**

On a Codex session the input bar carries Codex's own controls instead of Claude's:

- **Sandbox policy** — `Read` (file writes blocked) / `Write` (writes allowed inside the workspace, default) / `Full` (no sandbox — requires an explicit confirmation, styled red). On Windows, Codex needs a Windows sandbox for `Write`; when your Codex config (`[windows] sandbox`) names none, Hammoc runs Codex's `unelevated` sandbox (no administrator rights needed) for its conversations without writing that into your config — a sandbox your config names, such as `elevated`, is kept
- **Approval policy** — `Ask` (every non-trusted action asks) / `OnReq` (the model decides when to ask — in practice, when an action needs to leave the sandbox, such as writing outside the workspace or using the network) / `Auto` (the same moments, but Codex's **auto-review** answers instead of you: a reviewer agent weighs the risk and whether you asked for it, then lets the action run or refuses it — the Codex counterpart of Claude's Auto, same cyan color; default) / `Never` (skips ALL approvals, styled amber). `Shift+Tab` cycles this, the same muscle memory as Claude's permission mode
- **Auto-review lines** — at `Auto`, each review shows one line in the conversation: approved or denied, the risk level, how clearly you authorized it, and what was reviewed (a Hammoc tool name, a command, files, a host). Click the line for the reviewer's reasoning. Approved lines are gray like an API-retry line; anything else is amber. Each review takes a few seconds and some extra usage. The lines show only while the turn is running — Codex does not keep the verdicts in the conversation's own history, so when the turn ends (or you reload) they are gone; every verdict also goes to the server log (§16) as one line, which is the lasting record
- **Withheld answers** — when Codex marks an answer to be hidden or blocked under OpenAI's safety policy, the conversation shows one line saying so (for a hidden answer, with a pointer to a crisis line) in place of the answer, both while it runs and when reopened
- **Model selector** — Codex models only, fetched from your Codex CLI (plus a "Default (Codex config)" option that uses whatever your `~/.codex` config pins). The list is kept for 10 minutes; which model is the default is read again as soon as your Codex config files change. Switching back to "Default (Codex config)" after picking a model — or clearing a picked effort level — makes the next message run your config's model and level again, and follows the config if you change it later. If the configured default is not available on your ChatGPT plan, the send fails with the exact upstream reason — pick a listed model and resend
- **Reasoning level** — inside the model dropdown, the levels the selected (or config-default) model's catalog advertises, shown as-is (e.g. `low` … `xhigh`). With none picked, the level a message runs at is shown as "Default: <level>". Click the picked level again to clear it; switching to a model that lacks the level clears it. If the reasoning level is refused ("Unsupported value: '<level>' is not supported with the '<model>' model…"), the error lists the levels that model accepts — pick one here (or fix `model_reasoning_effort` in your Codex config if you sent at Default) and resend; switching the model alone does not help
- **Speed** — inside the model dropdown, under the reasoning level: **"Default"** (whatever speed your Codex config sets) plus the speed tiers the selected model's catalog advertises — today **Fast**, shown with the catalog's own description (e.g. "2x speed, increased usage" — the multiplier differs per model). Faster tiers use up your usage faster, so while one is active a small lightning badge stays on the model button even with the dropdown closed. The tier applies to each message you send with it; going back to "Default" really returns the next message to standard speed. Switching to a model that doesn't offer your tier resets it to "Default" and tells you so
- **Starting values** — a new session's controls start on your **Codex Defaults** chain (project override → global setting → the standard `Auto` × `Write` + config-default model — matching Claude's Auto default; see §13.22). Changes you make here stay session-only. On reopening an existing Codex session, the model and effort restore from the **last message you sent** in it and the speed from its last message — a value picked for it reopens as picked, and one sent at "Default" reopens at "Default", while the two policies re-seed from the defaults chain. A message Hammoc sends for you (a scheduled message, the usage-limit auto-resume, a message another session or Hami queues without naming a model) runs on the model and effort you picked and leaves that pick in place — so does a script runner step when your Codex Defaults set no model or effort
- Policy changes take effect from your **next** message

**Attachments on Codex sessions**

Codex sessions accept **image attachments** the same way Claude sessions do — the attach button, drag & drop, and clipboard paste all work:

- **Supported formats: PNG, JPEG, GIF, WebP** (several images per message, same shared limits: up to 5 files, 10MB per image, 20MB total)
- **PDF is not supported on Codex** — the Codex engine has no way to read documents and would silently drop their content, so Hammoc blocks PDFs up front with a clear message (the file picker doesn't even offer them). Use a Claude session for PDF work
- Attached images survive a refresh: reopening the session restores the message together with its images
- If Codex can't process an attached image (a 1×1 picture, for example), the model answers without seeing it. Once the turn ends, the image in your message is marked **Codex could not process this image**, and it stays marked after a refresh

**What's different from Claude sessions**

- Claude-only controls (permission mode, Claude model/effort selector, BMad agent button, slash `/` and star `*` palettes) don't appear — image attachments (see above), snippets (`%`), voice input, prompt history, and prompt chaining still work. The usage dots are engine-matched: Codex sessions show ChatGPT usage dots (fed live by each turn) instead of the Claude subscription dots
- **Rejecting an approval stops the turn, as on Claude** — every approval, a Hammoc tool's included; there is no "deny and continue", and the reject button says so ("stops this turn") on both engines. The partial answer up to that point is kept, and it ends cleanly (no error)
- **Questions from Codex wait for your answer**, as Claude's do: the turn stops at the question card until you pick an answer (or type your own), and the answered card stays in the conversation. To let Codex keep working instead, set **Codex Questions** to **Ask and keep working** (§13.22) — the question is then pinned as a choice card at the bottom of the message area, where it stays after a refresh or a long scroll, while the turn goes on. Choosing an answer sends it right away — into the running turn while it is still going, otherwise as your next message — and so does a message carrying the card's answer line (`<question> → <answer>`); any other message leaves the question open. Conversations started before a change of this setting may still ask either way
- Codex does not expose its reasoning, so there are no thinking blocks
- The context donut tracks Codex's own context window, and clicking it compacts the conversation as it does on a Claude session (Codex also compacts on its own as the window fills). Every compaction, yours or Codex's, shows as a divider in the conversation
- Rewind, message edit-as-branch, and Summarize & Continue are not available on Codex sessions. Delete works normally, and session export works too (see §3.6 — a Codex export is a single linear transcript, since Codex history has no branches)
- If another Codex program (the Codex app, the VS Code extension, Codex in a terminal) holds the conversation open for writing, the send is refused and the error card names that program. **Quit and resend** ends just that process after a confirmation (not the whole app or VS Code) and sends your message again once the conversation is free
- Multi-account switching for ChatGPT accounts is not available yet (single account — connect/inspect/disconnect, with live usage display in Settings and per-turn usage dots in the input area)

**Forking a Codex session**

Codex sessions fork from the **latest point only** (the whole conversation is copied into a new session — Codex has no first-class "branch from a past message"):

- The fork button appears **only on the last assistant message**, and never while a response is streaming. Earlier messages simply have no fork button — that's the honest boundary, not a bug
- The fork dialog reminds you of this ("Codex sessions fork from the latest point…"). Confirming opens a **new Codex session** with the full copied history and your fork prompt as its first new turn; the original session is untouched
- The forked session inherits the engine automatically — there is no engine choice on fork (Claude sessions keep their richer fork-from-any-message behavior unchanged)
- Branching from a past message and rewind remain unsupported on Codex and are rejected with a clear message

**Board actions with Codex** — see §10 (Project Board): pick **Codex** in the board's **Run engine** control and every card action that starts a session launches it on Codex.

**Recognizing Codex sessions**

Every session carries an engine badge in the session list and quick panel — **Claude** (blue) or **Codex** (green); a session opened but not sent to yet has none, because its first message decides the engine. There is no engine filter or grouping — the badge is read-only identity.

### 2.28 Applying MCP and Harness Changes Mid-conversation

A Claude conversation keeps its engine running between messages, and the engine reads its MCP servers, plugins, hooks and `CLAUDE.md` only when it starts. So an MCP server you add (`claude mcp add`, the Harness Workbench, `.mcp.json`) or log in to (`/mcp`) during a conversation is not visible to that conversation until its engine restarts. Two items in the chat header's ⋮ menu apply such a change without opening a new session:

- **Reload MCP** — Attaches the MCP servers configured since the engine started to the running engine, and reconnects servers that had failed or needed a login; the engine keeps running, so a turn in progress continues. A toast names what was attached, reconnected or could not connect. Servers come from your user and local settings and from the project's `.mcp.json` — only the `.mcp.json` servers you approved. A server's saved login is reused.
- **Restart engine** — For plugins, hooks and `CLAUDE.md` (or anything else read only at start): closes this conversation's engine, and the next message continues the same conversation on a new engine. If a turn is running, the engine closes after that turn ends — the turn is never cut off.

The AI can do the same with the Hammoc tools `hammoc_session_mcp_reload` and `hammoc_session_engine_restart` (§12.21): after adding an MCP server mid-conversation it can attach the server and use its tools in the same turn. The items appear only in Claude conversations that have started — a Codex conversation starts a fresh engine with every message, so changed settings apply from the next message by themselves. On a wide screen they sit in a ⋮ menu at the end of the header.
