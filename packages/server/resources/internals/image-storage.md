# Image Storage

When the user attaches an image to a chat message, Hammoc saves it under **Claude Code's per-project session data**, not inside the project being worked on. The same directory is used for Claude and Codex conversations, and also holds pictures a Codex turn generates or a restored Codex transcript carries inline. The user does not see this — they just attach and send. This document is for an agent that needs to read or correlate the file directly.

> **PDF attachments do not use this mechanism** — chat-attached PDFs are never written to disk. See the "PDF attachments" section at the bottom.
>
> **Text and code file attachments do not use it either** — they are saved inside the project. See "Text and code file attachments" at the bottom.

## On-disk location

```
<homeDir>/.claude/projects/<encoded-project-path>/images/<sessionId>/<filename>
```

- `<homeDir>` — User home directory (Read/Edit tools do not expand `~`, so resolve to the absolute path first).
- `<encoded-project-path>` — Claude Code's project slug: every character outside `[A-Za-z0-9-]` in the project's real path becomes `-` (full rule in [Session Storage](./session-storage.md)). Example: `D:\repo\hammoc` → `D--repo-hammoc`.
- `<sessionId>` — UUID of the chat session containing the message.
- `<filename>` — `<sha256-prefix-16chars>.<ext>` for the original. Thumbnails use `<sha256-prefix-16chars>_thumb.<ext>`.
- `<ext>` — One of `.png`, `.jpg`, `.gif`, `.webp`.

## Supported MIME types

| MIME | Extension |
|---|---|
| image/png | .png |
| image/jpeg | .jpg |
| image/gif | .gif |
| image/webp | .webp |

Anything else is rejected at attach time.

## How an agent reaches these files

- The chat message references each image via the API URL `/api/projects/<projectSlug>/sessions/<sessionId>/images/<filename>`. That URL is for the **browser** to render thumbnails — it is not a file-system path and Read tools cannot use it directly.
- To open the file from disk, build the absolute path under `<homeDir>/.claude/projects/...` using the rules above, then call Read with that path.

## Delivery to the model (SDK, CLI and Codex)

The on-disk location above is identical for every engine, but how the bytes reach the model differs:

- **SDK engine** — The image is embedded inline in the request as a base64 content block. The model receives it as a vision input directly; no file read occurs.
- **CLI engine** (currently disabled — the `cli` transmission mode is blocked, so Claude sessions run on the SDK engine; kept here for sessions and code that still reference it) — The interactive CLI channel carries only text, so the image is referenced **by path** instead. Right after storing, Hammoc grants the model read access to the session image directory (`<homeDir>/.claude/projects/<encoded-project-path>/images/<sessionId>`) via the CLI `--add-dir` flag, then appends an instruction to the prompt telling the model to open the listed absolute path(s) with its Read tool. The grant is scoped to exactly that one image directory (which sits outside the project cwd), and reading an `--add-dir`'d image this way does not raise a permission prompt.

- **Codex engine** — Each stored image is passed to the Codex app-server as a `localImage` item carrying its absolute path, next to the text item (an image-only send carries the images alone). Codex reads the file itself; no base64 travels over the RPC. Codex-generated images (and `input_image` data URLs found when a Codex transcript is restored) are written into the same session directory under the same content-hash filename scheme, so one picture resolves to one file whether it arrived live or on reload.

For an agent: in CLI mode an attached image arrives as a literal "use your Read tool to open this file" instruction carrying an absolute path under `.claude/projects/.../images/...` — that path resolves with the rules above.

## Lifecycle

- Images are written the moment the user sends a message with attachments.
- A session's `images/<sessionId>/` directory is removed when the session itself is deleted.
- Filenames are content-addressed (sha256 prefix), so attaching the same image bytes twice within a session reuses the same filename — automatic deduplication.

## Limits

- 5 attachments per message — a **shared cap across images, PDFs and text files combined**
- 10 MB per image; 20 MB combined raw size per message (all attachments together)
- Total per-session storage is bounded only by disk; there is no automatic eviction other than session deletion.

## PDF attachments (not stored on disk)

Chat-attached PDFs bypass this storage entirely:

- **No file is written** under `images/<sessionId>/` or anywhere else. The PDF travels to the model as an inline base64 `document` content block, and the stored chat message keeps only the original filename with an empty URL — there is no on-disk path an agent can Read.
- **Claude SDK engine only.** The CLI engine rejects any message carrying a PDF before it is sent (server-side validation error), so no CLI `--add-dir` path-reference variant exists for PDFs. A Codex session rejects PDFs too — the Codex protocol has no document item.
- Per-PDF size cap is 20 MB, inside the shared 5-attachment / 20 MB-combined message limits above.

If a task needs the PDF bytes themselves, the agent cannot recover them from session storage — ask the user to place the file into the project tree instead.

## Text and code file attachments (saved inside the project)

Text and code files (docs, data/config and source files — the client decodes them and always sends them as UTF-8 `text/plain`) are not stored under `.claude/projects/`:

- **Location** — `<project root>/.hammoc/uploads/<filename>`. The filename is the attached file's base name with reserved and control characters replaced by `_` (a dot-only name becomes `attachment.txt`). If a file of that name already holds the same bytes it is reused; if it holds different bytes the new file becomes `<stem>-1<ext>`, `<stem>-2<ext>`, ….
- **Delivery (every engine)** — The model gets no inline content. The engine copy of the prompt ends with a note: `[Attached text file saved into the project — read it with the Read tool when needed:` followed by one `- <absolute path>` bullet per file and `]`. Hammoc's own copy of the message (chat bubble, session-list preview, fork history) omits the note and shows the files as chips instead; history replay strips the note back off.
- **Lifecycle** — The files outlive the session: deleting a conversation does not remove them, and Hammoc never deletes them on its own. The user removes them from the project's attachment storage list (project settings), after which chips in past conversations that point to them stop opening. One stored file can serve several conversations.
- **Limits** — No per-file cap; they count toward the shared 5-attachment / 20 MB-combined message limits above.
