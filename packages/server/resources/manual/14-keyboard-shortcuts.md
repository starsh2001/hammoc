## 14. Keyboard Shortcuts

### Chat

| Shortcut | Action |
|----------|--------|
| `Enter` | Send message (desktop only) |
| `Shift+Enter` | New line in message |
| `ESC` | Abort generation / close command palette |
| `Ctrl+C` | Abort generation (only when no text is selected; otherwise copies) |
| `↑` / `↓` | Navigate prompt history (enter with the cursor at the start of the input; while stepping, `↑` works from the first line and `↓` from the last; on touch devices, swipe up on the empty input instead) |
| `/` | Open slash command palette (auto-triggered when input starts with `/`) |
| `*` | Open star command palette (auto-triggered when input starts with `*`, requires active agent) |
| `%` | Open snippet autocomplete palette (auto-triggered when input starts with `%`) |
| `Tab` | Insert the highlighted palette row (never sends). In a palette, `Enter` picks the highlighted row too — or sends when the input already equals it (§4.1) |
| `Shift+Tab` | Cycle the permission mode (Ask → Edits → Plan → Auto → Bypass — the same order as the mode button); in a Codex session, cycle the approval policy instead (§2.27) |
| `Ctrl` (hold) | Temporary chain mode while held |

### Message Actions

| Shortcut | Action |
|----------|--------|
| `Ctrl+Enter` / `Cmd+Enter` | Accept edited message |
| `ESC` | Cancel message edit |

### Quick Panel

| Shortcut | Action |
|----------|--------|
| `Alt+1` | Toggle Sessions panel |
| `Alt+2` | Toggle Files panel |
| `Alt+3` | Toggle Git panel |
| `Alt+4` | Toggle Terminal panel |
| `Alt+H` | Open / close the Hami tab (the quick panel's Hami tab in project conversations, the Hami window on project screens; not when the assistant is off) |
| `ESC` | Close the panel (or the Hami window) — on a PC only while focus is inside it (in the chat input `ESC` stays the chat's key); the full-screen panel on a phone closes wherever focus is |

Note: These shortcuts are disabled when an input or textarea is focused.

### File Explorer (tree view)

| Shortcut | Action |
|----------|--------|
| `↑` / `↓` | Move between items |
| `→` / `←` | Expand a folder / collapse it (or move to its parent folder) |
| `Enter` | Open the file, or expand / collapse the folder |
| `Home` / `End` | First / last item |

### Conversation Branches

| Shortcut | Action |
|----------|--------|
| `←` / `→` | Previous / next branch when the branch pagination control is focused (§2.22, §2.23) |

### Editor

| Shortcut | Action |
|----------|--------|
| `Ctrl+S` / `Cmd+S` | Save file |
| `ESC` | Close editor |

### Diff Viewer

| Shortcut | Action |
|----------|--------|
| `F7` | Next change |
| `Shift+F7` | Previous change |
| `ESC` | Close diff viewer (fullscreen mode) |

### Image Viewer

| Shortcut | Action |
|----------|--------|
| `←` / `→` | Previous / next image (when multiple images form a set) |
| `ESC` | Close image viewer |

### PDF Viewer

| Shortcut | Action |
|----------|--------|
| `←` / `→` | Previous / next page |
| `ESC` | Close PDF viewer |

### Media Player

| Shortcut | Action |
|----------|--------|
| `ESC` | Close media player (playback stops) |

### Terminal

| Shortcut | Action |
|----------|--------|
| `Ctrl++` or `Ctrl+=` | Increase font size |
| `Ctrl+-` | Decrease font size |
| `Ctrl+0` | Reset font size |
| `Home` / `End` | Start / end of the shell line |
| `Ctrl+` letter (not V) | Sent to the shell as a control key (e.g. `Ctrl+R` history search, `Ctrl+L` clear) |
| `Alt+` letter | Sent to the shell as Meta (e.g. `Alt+B` / `Alt+F` word jump) |
| `←` / `→` | Switch between terminal tabs |
| `Delete` | Close active terminal tab |
