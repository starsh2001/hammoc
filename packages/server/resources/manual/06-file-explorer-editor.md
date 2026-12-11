## 6. File Explorer & Editor

### 6.1 File Explorer

Access the file explorer from the sidebar tab. Toggle between views with the toolbar button:

**Grid View (Finder-style, default)**
- Icon-based card display with folder/file icons
- Click folders to navigate in, click files to open
- ".." entry to navigate to parent directory
- Breadcrumb navigation at the top

**List View (hierarchical tree)**
- Recursive tree with expand/collapse chevrons
- Lazy-loaded subdirectories
- Sorted by type (folders first) then by name
- Keyboard navigation: ArrowUp/Down/Left/Right, Enter, Home/End

**Context Menu** (right-click or ⋮ button on hover). On a phone or tablet you can also **press and hold** a Grid item (about half a second) to open the same menu — moving your finger while holding scrolls instead
- **New File** / **New Folder** — Creates via an inline name input. Chosen on a folder, it creates inside that folder (the Grid view opens the folder first; the List view expands it); chosen on a file, it creates next to that file
- **Copy** / **Cut** / **Paste** — Copy or move files and folders within the project. Paste goes into the folder whose menu you used (or the current folder from a file's menu). Copying into the same folder names the copy `name - Copy.ext`. A folder with more than 1000 entries cannot be copied
- **Download** — Download individual files (files only)
- **Rename** — Inline renaming
- **Delete** — With confirmation dialog

Right-clicking empty space in the Grid view opens the menu for the folder you are viewing: it creates and pastes into that folder, and offers no Copy, Cut, Rename or Delete (at the top level that folder is the whole project). The project folder itself can never be deleted from the file explorer, nor can the top-level `.git`, `node_modules` and methodology folders (`.bmad-core`, `.grovespec`, `.weavedoc`) or anything inside them ("Protected paths cannot be deleted.").

**File Upload**
- Drag and drop files from your OS into the Grid view to upload them
- Paste files from clipboard (`Ctrl+V`) while the file explorer is focused
- The **Upload** button in the toolbar opens a file picker
- Uploads go to the folder being viewed, up to 10 files of 10 MB each; an existing name is never overwritten — the whole batch is refused instead

**Toolbar**
- **Search** — File search with real-time filtering
- **Hidden files** — Toggle visibility of ignored patterns (`.git`, `node_modules`, `.env`, `dist`, etc.)
- **View toggle** — Switch between Grid and List views
- **Open in OS explorer** — Opens the project folder in your OS file manager (Explorer, Finder, etc.). Only shown when accessing via localhost
- Default view mode configurable in settings

### 6.2 Text Editor

Click any text file to open it in the built-in editor:

- **Syntax highlighting** — Language-aware (detected from file extension)
- **Line numbers** and **active line highlighting**
- **Save** — `Ctrl+S` / `Cmd+S` or the save button
- **Close** — `Escape` key or the X button
- **Unsaved changes warning** — Confirmation dialog prevents accidental data loss
- **File size limit** — Files over 1MB are truncated and read-only
- **Files outside the project** — A local file outside the project (for example a path from another repository shown in a chat) opens for viewing; saving it is refused — only files inside the project can be written
- **Binary files** — When a binary file is opened (executables, archives, etc.), the editor body shows the file's human-readable size (e.g., `104 B`, `5.0 MB`) together with a **Download** button for direct download. Images open in the image viewer (§6.4) and PDFs in the PDF viewer (§6.6) instead

**External change detection**

The server watches open files and pushes a notification if the file changes on disk outside Hammoc — or is saved from another browser that has the same file open (your own saves never raise a banner in the browser that saved). An alert banner appears above the editor:

- **File modified on disk (clean editor)** — Amber banner with **Reload** (re-read from disk) and **Dismiss** (keep current view)
- **File modified on disk (with unsaved edits)** — Amber banner warning that saving will overwrite the external changes; same Reload / Dismiss buttons
- **File deleted on disk** — Red banner with a **Dismiss** button (no reload is possible). If the file comes back (for example `git stash` then `git stash pop`), the banner turns into the amber "modified" one so you can reload it
- **Stale-write conflict** — If you try to save a file that was modified on disk since you opened it, the save is rejected and a red banner offers **Reload** (discard your edits) or **Overwrite** (force-save over the external changes)

### 6.3 Markdown & HTML Preview

For `.md` files:

- Toggle between **Edit** and **Preview** modes via the header button
- Preview renders full markdown with styles
- Default mode (Edit or Preview) configurable in settings

For `.html` / `.htm` files:

- The same **Edit / Preview** header toggle is available
- HTML files always open in **Preview** first (the markdown default-mode setting does not apply to them)
- The preview runs in a sandboxed frame isolated from the app; external resources (fonts, CDN scripts, images) are allowed so the page renders as intended
- Relative references (`./style.css`, `images/logo.png`) load from the HTML file's own folder and the folders under it, read-only, through a short-lived link (about 15 minutes) made for that preview — files outside that folder, and hidden files and folders inside it (names starting with `.`, such as `.env` or `.git/`), are not reachable from the preview. The page's own scripts can load stylesheets, scripts, fonts and images from that folder but cannot read the contents of other files there
- Links open in a new browser tab instead of navigating inside the preview frame; in-page links (`#section`) scroll within the preview

### 6.4 Image Viewer

Click any image file to open the viewer in a fullscreen overlay:

- **Zoom in/out** — Button controls or mouse wheel scroll (wheel zoom cancels any active fit mode)
- **Drag to pan** — Click and drag to move the image. Pan position is clamped so the zoomed image cannot be dragged completely off-screen
- **Zoom percentage** — Displayed between zoom buttons. On phone-width screens the zoom buttons and percentage are hidden — pinch instead. With several images, Previous / Next buttons in the header also move between them
- **Fit controls** — Header buttons for **Actual size (100%)**, **Fit to screen**, **Fit to width**, and **Fit to height**. The active fit mode is cleared when you manually zoom with the wheel
- **Touch gestures** (mobile / touchscreen):
  - **Pinch** with two fingers to zoom. The zoom is anchored at the midpoint between the two fingers so the content under your fingers stays put
  - **One-finger drag** pans the image when it's zoomed in (with edge clamping)
  - **One-finger horizontal swipe** (when the image fits on screen) navigates to the previous / next image in the set. A swipe needs to exceed roughly 50 px horizontally and be more horizontal than vertical to trigger
- **Multi-image navigation** — When multiple images are available (a chat message with multiple attachments, **or a file-explorer image opened from a folder containing other images**), they form a navigable set. Left/right arrow keys move between images and zoom resets to fit on each change. The header shows the current position (e.g., `filename (2/5)`)
- **Close** — `Escape` key or the X button
- Supports PNG, JPEG, GIF, WebP, SVG, BMP, ICO

### 6.5 Quick File Panel

Access files without leaving the chat:

- Open the quick panel and switch to the Files tab
- **Recently opened** files appear at the top (max 5 per session)
- Search and navigate the file tree
- **Next to the search box** — **Show hidden files** toggle, **Open in OS explorer** (localhost only) and **Refresh file list**: the tree does not follow changes on disk by itself; the refresh button re-reads it, so files a conversation, git or a methodology switch created or removed show up without closing the panel
- Click to open in the editor overlay
- **Open in full tab** — The maximize button in the panel header jumps to the full Files tab (see §3.5)

### 6.6 PDF Viewer

Click any `.pdf` file — in the file explorer, the quick file panel, or search results — to open it in a fullscreen PDF viewer:

- **Page navigation** — Previous / Next buttons or the `←` / `→` arrow keys, with the current page and total count shown in the header
- **Zoom** — In / Out buttons from 25% to 400%; at 100% the page fits the viewer width
- **Download** — Download the original file
- **Close** — `Escape` key or the X button

PDFs render in-app with no browser plugin. (Previously PDFs fell through to the generic binary-file view with only a size readout and Download button.)
