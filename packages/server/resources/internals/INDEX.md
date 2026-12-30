# Hammoc Internals (Agent-Only Reference)

This folder documents Hammoc's internal mechanisms that an in-IDE agent may need to read or correlate, but that are deliberately omitted from the user-facing manual. The user does not need to know any of this; the agent does.

## How to use

Read individual entries **on demand** when the user's request involves the underlying mechanism (for example: correlating an attached image with a file on disk, understanding how a session ID maps to a JSONL file). Do not pre-load this folder.

## Entries

- [Image Storage](./image-storage.md) — On-disk path and filename scheme for chat-attached images, and why chat-attached PDFs have no on-disk copy at all
- [Session Storage](./session-storage.md) — Where Claude transcripts and Codex rollouts live, the project-path slug rule, the session index Hammoc keeps, the JSONL message tree (branches, compaction), and how to search past conversations safely
- [Harness File Layout](./harness-files.md) — Where `.claude/` items (skills, commands, agents, output styles, permissions, hooks, MCP servers, `CLAUDE.md`) and the Codex-side hooks live on disk, precedence between scopes, when changes take effect, the Context Builder's Hammoc-managed SessionStart files, protected values, plugin install state, and how the Secret-on-Shared guard relates to direct file writes
- [Observability Storage](./observability-storage.md) — Where the MCP call log and exact-token-count cache live, their JSONL/JSON format, body-stripping, and 90-day retention (the panel's longest time window)
- [G2 Glasses Accessory Storage](./g2-accessory.md) — Where the G2 accessory keeps its settings (`g2.json`, backed up) and secrets (`g2-credentials.json` — Soniox key and relay identity, never backed up, never to be echoed), and when the relay identity is re-minted
- [BMad QA-Fix Marker](./bmad-qa-fix-marker.md) — The `<!-- hammoc:qa-fix -->` story-file convention that drives QA re-review recommendations and the board's "QA Fixed" badge

## Maintenance

Add a new file here whenever there is internal behavior the agent needs to act on but the user does not need to see. Likely future entries:

- Permission-mode internal effects on the SDK call
- Snippet resolution order and substitution rules

Each new file should describe the on-disk reality (paths, formats, lifecycle), not the user-facing UI behavior — that belongs in the user manual.
