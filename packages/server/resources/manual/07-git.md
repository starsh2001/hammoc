## 7. Git

### 7.1 Git Status

The Git tab shows the current repository state with automatic refresh:

- **Top bar** — Branch selector dropdown + Pull/Push buttons
- **File groups** — Three collapsible sections (chevron toggle), each with file count badge:
  - **Staged Changes** — Files ready to commit (status indicators: M green, A green, D red, R blue)
  - **Changes** — Modified files not yet staged (status indicators: M yellow, D red)
  - **Untracked** — New files not tracked by Git (status indicator: ?)
- **File click** — Clicking a file name opens the Diff viewer slide panel (see 7.8)
- **Error banner** — Git errors appear at the top and auto-clear; dismiss manually with X. When git gave a reason (a hook's output, a push rejection, a missing author identity), it is shown under the message and the banner stays until you dismiss it or start another Git action. An error goes away once what failed succeeds: the next Git action replaces it with its own outcome, and a failed refresh clears when that refresh next succeeds
- **Clean state** — When no changes exist, a green checkmark with "No changed files" message is shown

### 7.2 Staging Files

- **Stage individual files** — Click the "+" button next to each file (appears on hover)
- **Stage all** — Click "+ All" in the group header to stage all files in that group
- **Unstage individual** — Click the "-" button on staged files (appears on hover)
- **Unstage all** — Click "- All" in the Staged Changes group header

### 7.3 Committing

1. Stage the files you want to commit
2. Write a commit message in the textarea
3. Click **"Commit"** (enabled only when staged files exist and message is non-empty)
4. The commit history refreshes automatically after a successful commit
5. If the commit fails (a hook rejects it, no author identity, …), the error banner shows git's own reason — for a hook, its output — and stays until you dismiss it or start another Git action (a successful retry clears it); your message stays in the box so you can retry. A hook that fails without printing anything is reported as a failed commit, not as "nothing to commit". The same goes for a branch name that could not be created

> **Note:** "Stage All & Commit" is available only in the Quick Git Panel (see 7.7). The full Git tab requires staging first, then committing separately.

### 7.4 Branch Management

- **Branch selector** — Dropdown button in the top bar showing the current branch
- **Branch list** — All local branches displayed; current branch highlighted with a blue checkmark
- **Create branch** — Input field at the bottom of the dropdown; press Enter to create the branch and switch to it
- **Switch branch** — Click on a branch name to switch
- **Uncommitted changes warning** — If there are staged, unstaged, or untracked files, a confirmation dialog appears before switching
- **Keyboard navigation** — ArrowUp/Down to navigate, Enter to select, Escape to close dropdown

### 7.5 Commit History

- Browse recent commits (up to 20 in the full tab):
  - Short commit hash
  - Commit message
  - Author name
  - Relative timestamp (e.g., "2h ago", "3d ago"; older than 30 days shows the date)

### 7.6 Pull & Push

- **Pull** — Fetch and merge remote changes (↓ arrow button)
- **Push** — Upload local commits to remote (↑ arrow button). A branch that already tracks a remote branch pushes exactly as `git push` would in that repository — git's own push settings (`push.default`, `pushRemote`) pick the destination — and keeps tracking it. With git's default settings that is the tracked branch when it has the same name; a branch cut from another branch (for example `git checkout -b feat origin/main`) is refused rather than pushed onto `main` — publish it once in a terminal (`git push -u origin feat`). A branch that tracks nothing yet is published under its own name to `origin` (or to the only remote, if there is just one) and starts tracking it; with several remotes and none named `origin`, Push refuses rather than guess — set the upstream once in a terminal (`git push -u <remote> <branch>`)
- **Ahead/Behind counts** — Each button shows the number of commits ahead or behind the remote branch the current branch tracks
- **No prompts** — Git runs on the server, where nobody can answer a password or passphrase prompt, so Push and Pull never wait for one: missing credentials fail at once with the credential guide (§7.11). A transfer that produces no output at all for five minutes is stopped
- Errors displayed in the error banner, together with git's reason (for example "Need to specify how to reconcile divergent branches", or the remote's rejection). A pull that stops on merge conflicts is reported as a conflict, never as a completed pull — also when the remote commits were already fetched — and the conflicted files show up in the change lists to resolve

### 7.7 Quick Git Panel

Lightweight Git access from the quick panel side bar:

- **Branch name** with changed file count badge (e.g., "3 changes")
- **Commit input** — Textarea for commit message
- **AI split commit button** — A purple dashed button labeled "Split changes into logical commits / AI handles it in a new session" appears when uncommitted changes exist. Clicking it creates a fresh session, sends the `%split-commit` snippet, and navigates you into that session. Hidden on a clean working tree. See §7.10 for details
- **"Stage All & Commit"** — Single green button that automatically stages all unstaged/untracked files and commits in one action
- **Success message** — Displayed briefly after a successful commit
- **Recent commits** — Shows only the 3 most recent commits (hash, timestamp, message)
- **Open in full tab** — The maximize button in the panel header navigates to the full Git tab for advanced operations (replaces the old "View in Git Tab" footer link)
- **Git init support** — If the project is not a Git repository, shows "Git repository is not initialized" with a **Git Init** button

### 7.8 Diff Viewer

- Clicking a file in the Git tab opens a **slide panel** from the right side
- Shows the diff for the selected file, inline by default
- **Layout toggle** — Two buttons in the panel header switch between inline and side-by-side; the choice is remembered in this browser (separately from the chat diff viewer, §2.7). Hidden for binary or too-large files
- **Binary and large files** — A binary file shows "Binary file differs" instead of a diff. A file whose compared version (the last commit, the staged copy, or the working copy) is over 1 MB — the same limit as the file viewer — shows "File is too large to show changes" and its content is not loaded
- **Close** — Click X button, click the backdrop, or press Escape

### 7.9 Git Repository Initialization

If the project directory is not a Git repository:

- **Git tab** — Shows "Initialize Git repository" with a **Git Init** button
- **Quick Git panel** — Shows "Git repository is not initialized" with the same **Git Init** button
- After initialization, the Git status refreshes automatically

### 7.10 AI-Assisted Split Commit

A purple dashed chip — **"Split changes into logical commits / AI handles it in a new session"** — appears whenever there are uncommitted changes (staged, unstaged, or untracked). The chip is hidden on a clean working tree.

It appears in two places:

- **Git tab** — Above the change lists
- **Quick Git panel** — Between the branch status and the commit textarea

Both are the same purple dashed chip with a sparkles icon.

Clicking it:

1. Creates a fresh chat session
2. Auto-sends the bundled `%split-commit` snippet, which asks the AI to inspect the working tree (`git status` / `git diff`), group changes into coherent units, and produce one conventional-style commit per group
3. Navigates you into that session so you can watch the work and approve each commit

### 7.11 Git Not-Installed & Auth-Failed Detection

Hammoc detects common Git environment problems and shows actionable guidance instead of cryptic errors:

**Git not installed:**
- The Git tab and the Quick Git panel show a friendly message explaining that Git is not installed (instead of offering to initialize a repository)
- A **"Download Git"** button links directly to the official Git download page
- No Git functionality is available until Git is installed

**Authentication failed:**
- When push or pull fails due to missing credentials, an amber credential setup guide banner appears in the Git tab
- The banner shows two common credential setup methods:
  - **SSH** — `ssh-keygen -t ed25519` command in a copyable monospace box
  - **HTTPS** — `git config --global credential.helper store` command in a copyable monospace box
- A link to the GitHub authentication documentation is provided
- The banner remains visible until manually dismissed or another Git action starts (a retry that fails the same way shows it again)
