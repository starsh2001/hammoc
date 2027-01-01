# Session Storage

Where each engine keeps a conversation's transcript, how a Hammoc session id names the file, and the index Hammoc keeps beside it. Read these files when no `hammoc_session_*` tool answers the question — for example a text search across a project's past conversations. Treat them as read-only: the engines and Hammoc own them, and a hand edit can corrupt history.

`<homeDir>` must be resolved before use — Read / Grep do not expand `~`.

## Project folder (both engines)

    <homeDir>/.claude/projects/<projectSlug>/

- `<projectSlug>` is both Hammoc's project slug and Claude Code's folder name: the project's real path (symlinks and junctions followed; on Windows the on-disk letter case) with every character outside `[A-Za-z0-9-]` replaced by `-`. `D:\repo\my_app` → `D--repo-my-app`; `/home/me/my_app` → `-home-me-my-app` (POSIX keeps the leading `-`). A name over 200 characters is cut to 200 and followed by `-<base-36 hash>`. Get a project's slug from `hammoc_project_list` rather than computing it.
- `_`, `.` and spaces all fold to `-`, so two paths can share one slug; the index names the real path.

| Entry | Content |
|---|---|
| `<sessionId>.jsonl` | Claude transcript (Claude sessions only) |
| `sessions-index.json` | `{ version, entries[] }` — Claude Code's index (an older form has a top-level `originalPath`). Hammoc creates one, marked `"_generatedBy": "hammoc"`, for a folder Claude never wrote. Entries: `sessionId`, `firstPrompt`, `messageCount`, `created`, `modified`, `projectPath`; Hammoc adds `provider` (absent = `claude`), `codexRolloutPath` and model / effort picks |
| `images/<sessionId>/` | Attached and generated images — see [Image Storage](./image-storage.md) |
| `history-cache/<sessionId>.json` | Hammoc's parse cache of a Codex rollout; disposable |
| `history-cache/<sessionId>.claude-records` + `<sessionId>.claude-meta` | Hammoc's on-disk copy of a Claude transcript of 8 MB or more: the parsed records (append-only) and the read position, head/tail fingerprints and parse state they were taken at. A read with no memory entry loads the copy and parses only the transcript bytes past that position; any mismatch removes the copy and re-parses the transcript. Disposable |

The whole `history-cache/` folder under every slug is left out of backups (both caches are rebuilt from the transcripts, which are backed up).

## Claude sessions

- Hammoc session id = Claude Code session id = the `.jsonl` basename (a UUID).
- One JSON object per line. Conversation lines have `type` `user`, `assistant` or `system`, with `uuid`, `parentUuid`, `timestamp` and `message` (role + content blocks: `text`, `tool_use`, `tool_result`, …). Other types are bookkeeping.
- The file is a tree: each line names its parent in `parentUuid`. An edited message or a rewind adds a new child under an earlier parent, so a line with several children is a branch point, and the visible conversation is one root-to-leaf path. A compaction starts a new root — a `system` line with `subtype: "compact_boundary"` — and later dialogue continues under it.
- A grep also matches abandoned branches. Follow the `parentUuid` chain, or use `hammoc_session_history` / `hammoc_session_branches`, before treating a hit as part of the current conversation.

## Codex sessions

- Hammoc session id = Codex thread id.
- There is no `.jsonl` in the project folder: the `sessions-index.json` entry with `"provider": "codex"` is Hammoc's whole record of the conversation. A thread started outside Hammoc (the `codex` CLI) has no entry and is not in Hammoc's list.
- The transcript is Codex's rollout: `<codex home>/sessions/YYYY/MM/DD/rollout-<ISO timestamp>-<threadId>.jsonl`, where `<codex home>` is `$CODEX_HOME` when the server was started with it, else `<homeDir>/.codex`. `codexRolloutPath` only caches its location — when it is missing or stale, find the file by its `-<threadId>.jsonl` or `-<threadId>.jsonl.zst` suffix under the date folders.
- Codex compresses the rollout of a thread left idle for a while (10–14 days on Codex 0.177.4): the file becomes `rollout-<ISO timestamp>-<threadId>.jsonl.zst` (zstd, modification time kept), and Codex unpacks it back to `.jsonl` when the thread is resumed — the two names never exist together. `codexRolloutPath` and Codex's own index can still name the `.jsonl`. Grep cannot see inside a `.zst` and Read shows binary: use `hammoc_session_history` (Hammoc reads both forms, given Node.js 22.15 or later), or decompress into a temporary copy (`zstd -d -c <file>`, or `zlib.zstdDecompressSync` on Node.js 22.15+). Never unpack one in place.
- Each line is `{ timestamp, type, payload }`. Content is in `response_item` lines: `message` (role `user` / `assistant` / `developer`), `function_call`, `custom_tool_call`, `function_call_output`, and `reasoning` (encrypted, unreadable). `session_meta`, `turn_context` and `event_msg` are metadata and events. User-role messages also carry injected text (AGENTS.md instructions, permission notes) that the person did not type. A rollout is linear — no branches.
- A forked thread's rollout holds only its own turns. Its `session_meta` names the source (`forked_from_id`) and a cut point (`history_base`); the full transcript is the source up to that cut, then this file.
- Rollouts store tool output verbatim, base64 images included, and can reach hundreds of MB — grep them; never Read one whole.

## Lifecycle

- The engine creates the file on the first turn; a just-started session can be listed before its file exists.
- Claude Code deletes transcripts older than `cleanupPeriodDays` in `~/.claude/settings.json` (default 30) when an engine starts. Codex keeps rollouts until they are deleted, compressing idle ones (above).
- Deleting a conversation in Hammoc removes the Claude `.jsonl`, or for Codex the index entry and (through Codex) the thread.
- Moving a project renames the folder and rewrites the paths inside its transcripts and rollouts — compressed rollouts only on Node.js 22.15 or later; an older one leaves them naming the old folder.
