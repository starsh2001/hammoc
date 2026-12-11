# Hammoc Bundled Skills

Source of truth for the skills Hammoc ships as its `hammoc` plugin bundle.
At server boot, `packages/server/src/services/bundledSkillsSyncService.ts`
mirrors this directory into `~/.claude/plugins/hammoc/skills/` and the Hammoc-owned
Codex copy `~/.hammoc/codex-skills/skills/` (version-compared, restored when
missing — same discipline as the bundled-docs sync in `manualSyncService.ts`).

This folder is a **pure asset directory** — deliberately NO `package.json`, so
the root `workspaces: ["packages/*"]` glob does not treat it as a workspace
(npm only registers folders that contain a `package.json`). It ships to npm via
the root `package.json` `files` array, unbuilt — the server reads the sources
directly.

## Layout

One skill = one directory:

```
packages/bundled-skills/
└── <skill-name>/
    ├── SKILL.md          # required — YAML frontmatter (name, description) + body
    ├── references/       # optional bundle subdirectories
    ├── examples/
    ├── scripts/
    └── assets/
```

A directory without `SKILL.md` is ignored by the sync (not a skill).

## Runtime identity

Deployed skills surface to Claude under the plugin-qualified namespace
`hammoc:<skill-name>` and show a "Bundled" badge in the Hammoc SkillPanel.
Codex sees them under the bare `<skill-name>`, registered per turn only in the
Codex sessions Hammoc itself opens (a same-named user/project skill wins).
Bodies must read the same on both engines — no Claude-only substitutions such
as `$ARGUMENTS`.
They are read-only at the deploy target; users customize by copying to
global/project scope (the copy is never overwritten by the sync).

## Shipped skills

Story 40.7 shipped four; Story 55.2 added `script-from-prompt`; Story 55.5
replaced `queue-from-prompt` with its successor `script-from-prompt` (the queue
system itself became the Script Runner). Current set:

| Skill | Hammoc systems it bridges | MCP tools |
|-------|---------------------------|-----------|
| `create-board-issue` | conversation → Kanban board issue file | none (file-based) |
| `snippet-on-the-fly` | repeated prompt → %-snippet → immediate inject | `hammoc_snippet_list/read/create/inject` (graceful without) |
| `board-standup` | board issue files → standup summary + priorities | none (file-based, read-only) |
| `script-from-prompt` | conversation plan → HammocScript → dry-run converge → runner instance | `hammoc_runner_dry_run/spawn/wait` (graceful without) |

Content ground rules (skills live OUTSIDE this repo once deployed):
no repo-relative links, no hardcoded output language (follow the
conversation), no assumption that the hammoc MCP tools exist — tool absence
(sessions not launched by Hammoc, Claude or Codex) is a normal degradation
branch, because `plugin.json` deliberately declares no MCP servers.

The shipping-pin unit test in
`packages/server/src/services/__tests__/bundledSkillsSyncService.test.ts`
asserts this directory enumerates to exactly the skills above with valid
frontmatter — extend it when adding, renaming or retiring a skill.
