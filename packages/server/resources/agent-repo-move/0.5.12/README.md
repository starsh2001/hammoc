# agent-repo-move

Move a repository that AI coding agents have worked in, without losing their session history.

Claude Code, Codex and [Hammoc](https://github.com/starsh2001/hammoc) remember your
sessions by the project's absolute path. Move or rename the folder and that history
is orphaned: `claude --resume` no longer finds it, Codex stops listing the threads,
Hammoc hides the project. `agent-repo-move` moves the folder **and** every record that
points at it, as one journaled operation you can undo.

```sh
npx agent-repo-move D:\work\MyApp D:\repo\my-app            # dry run: shows every change
npx agent-repo-move D:\work\MyApp D:\repo\my-app --apply    # do it
npx agent-repo-move undo                                    # changed your mind
```

## What it updates

| Tool | Records |
|---|---|
| **Claude Code** | the project folder under `~/.claude/projects` (renamed to the new path's name, or merged if one already exists); `cwd`, tool inputs and attachment paths inside transcripts and sub-agent transcripts; `sessions-index.json` (`originalPath`, `projectPath`, `fullPath`); project memory; per-project settings in `~/.claude.json` (merged if the new path already has some); `githubRepoPaths`; prompt history |
| **Codex** | the thread index (`state_N.sqlite`: `threads.cwd`, `project_roots.path`); `cwd` in rollout files (also the zstd-compressed `.jsonl.zst` Codex keeps an idle thread as — rewritten compressed); trusted-project keys (lower-cased spelling kept) and hook-approval keys (the path of the file declaring the hook) in `config.toml` |
| **Hammoc** | script-runner records (folder + `meta.json`, modification time preserved so paused runs still resume); scheduled prompts (slug and working directory); observability log; methodology archive; guarded baseline (`~/.hammoc/guarded` — the values a person accepted for the project's protected files, moved as is); turned-off local hooks and MCP servers (`~/.claude/local-disabled`, paths inside rewritten); the Codex history cache (dropped; rebuilt automatically) |
| **Repository** | absolute paths in `.claude/settings*.json`, `.mcp.json`, `.hammoc/hooks/*`, `.codex/*.toml`; `git worktree repair` for linked worktrees |

Paths are matched in every spelling they occur in — `\`, escaped `\\`, double-escaped
`\\\\`, `/`, `\\?\` prefixes, either drive-letter case — and written back in the same
spelling. Matches respect path boundaries: `MyApp2`, `MyApp.sln` and `MyApp-old` are
left alone. Documentation (`README.md`, `CLAUDE.md`, `AGENTS.md`) is reported, not
rewritten.

Project folder names follow Claude Code's own rule (Claude Agent SDK and CLI 0.3.310). The
name comes from the folder the engine really works in: symbolic links and junctions on the
way are followed, at any length, and macOS paths are put in NFC. A name longer than 200
characters is cut to its first 200 and given `-` and a hash of that path. A move to, from
or between deep or linked paths leaves the sessions under the name Claude Code looks for,
and Hammoc's records take the same name. A destination that does not exist yet is named by
following the links down to its nearest existing folder. A project given by a link's
spelling is also recognised by its real path, which is what Claude Code records; moving a
path that is itself a link renames the link and leaves the sessions where they are. A folder
written under the whole name, or under the link's spelling (by Hammoc or agent-repo-move
before they followed the rule), is merged into it. A move journaled by an older version is
undone by the names in its journal.

A project inside the folder that moves goes with it whatever spelling its records give it.
Every path Claude Code, Codex and Hammoc keep a project by is judged by where it really leads,
so a project recorded through a link on the way (`D:\via\work\App` with `via` leading to the
folder holding `work`), or by a link to a folder inside (`D:\links\App`), moves too: its
sessions, Hammoc's records and its Codex threads follow, its path is written as the destination
is given, and the plan's `mapping.slugPairs` names its folder. A link whose target is gone
leads where it stores — where the engine worked through it — so `--already-moved` after a hand
move still finds such a project, and a link left at the old place that leads nowhere no longer
counts as the folder still being there. The journal keeps where the moving folder really was
and is (`fromEngine`, `toEngine`; `list` shows them, `null` for a move journaled before 0.5.5),
so a path recorded as the real one can be followed through the move after a link on the way is
gone.

A path in the records goes where the spelling that reaches it goes. Reached by the folder as
given, it is written as the destination is given. Reached only by the real path — the folder is
given through a link, and the path is one Claude Code recorded (it records the real path it works
in) or a project registered by its real path — it is written as the real path of the destination:
moving `D:\via\work` (`via` leading to `D:\place`) to `D:\via\work2` writes a project inside
recorded as `D:\place\work\App` as `D:\place\work2\App`, not as `D:\via\work2\App`, which would
lead nowhere once `via` is gone (before 0.5.6 it was written as the destination is given). A
spelling the move breaks (a link to a folder inside, a path through a link to where the folder
was) is written as the destination is given. Undo takes the real path back the same way
(`toEngine` to `fromEngine`) in a file changed after the move, and a move journaled before 0.5.5
is undone as before.

Given through a link and moved where no link is on the way, the folder's two spellings come to
one path: `D:\via\work` and `D:\place\work` both become `D:\else\work2`, so a file changed after
the move no longer tells which a path was. Such a move keeps in its journal the spelling every
project path the records give in the folder had — each Claude project folder's, the
`~/.claude.json` keys, Codex's threads and trusted keys (`mapping.pathPairs` in the plan and the
journal, `pathPairs` in `list`; since 0.5.7, no other move has it) — and undo takes a changed file
back by it: a project inside recorded as `D:\place\work\App` comes back as `D:\place\work\App`, not
as `D:\via\work\App`, which would lead nowhere once `via` is gone, while the folder recorded as
`D:\via\work` comes back by that spelling. A path goes back by the deepest recorded path that
holds it, so a project's files follow its spelling; one no recorded path holds (written after the
move by an engine working there, which records the real path) goes back as the real path. A move
journaled before 0.5.7 is undone as before: where both spellings came to one path, as the folder
was given.

A project that does not move can have the same fix: give its path twice with
`--already-moved` (`planMove({ from: p, to: p, alreadyMoved: true })`). Nothing moves and the
project path written in the records stays as it is; the records the path keeps under its
whole name, or under the name of a link's spelling (give the path by that spelling) — the
Claude project folder (merged into the engine's folder if both exist, sessions index
included) and Hammoc's runner records, scheduled-prompt slugs, observability log, methodology
archive, guarded baseline and turned-off local hooks and MCP servers — take the name the
engine uses, journaled like a move so `undo` takes them back. A path with nothing under
another name plans no change: `plan.ops` is empty (the CLI then applies nothing; callers of
the library should not apply it either).

A folder Hammoc up to 1.9.0 named counts too (since 0.5.8). Hammoc named it from the path exactly
as it was registered: every character outside `[a-zA-Z0-9-]` as `-`, then one leading `-` dropped,
so a POSIX path's folder has no leading hyphen and a path registered by its 8.3 short name keeps
that spelling (give the path by that spelling). Such a name is no proof — the old name of `/-x/y`
is the current name of `/x/y` — so the folder is taken only under the path its own records name
(the session index's `originalPath`, an entry's `projectPath` or a transcript's `cwd`): as given,
in the disk's spelling, or its real path. A folder whose records name another path, or no path,
stays where it is. So, with a `CLAUDE_MERGE_CONFLICT` warning, does one whose engine-named
counterpart holds another project's records, or one holding a conversation that started in another
project (since 0.5.9) — the conversation's first `cwd` says where it started; a subfolder of the
project is the project, and working somewhere else later changes nothing.

Hammoc's runner records and schedule keep the project folder name in their `projectSlug` fields.
A move changes the name there (the field's whole value) and in a path to the Claude project folder
(`.claude/projects/<name>`, absolute or `~/…`), and undo takes back the same places (since 0.5.9).
Anything else in those files — a prompt, a runner script, a name given to a session — is someone's
text and keeps the word, even when it is the folder's name; the moved folder's own path is followed
in them, as everywhere. A move journaled by an older version changed the name as a word and is
undone the same way.

A path with two names — a long path's whole name, written before the length rule, and the
engine's — can have Hammoc records of one kind under each, and both would take the one new name.
The engine's records take it, and the others stay under their old name with the conflict note
their kind has for a destination that exists (since 0.5.10; before, the plan held two renames to
one place: a folder's second rename failed part-way through the apply, and the observability log's
overwrote the first). Each Hammoc conflict note gives the record left in place as `from`, beside
the destination it could not take as `path`.

By default paths mentioned inside conversations are updated too, so a resumed session
sees the files where they now are. `--minimal` limits changes to structural fields.

## Safety

- **Dry run by default.** Nothing changes until you pass `--apply`.
- **Journaled.** Each change is recorded before it happens and the original is kept
  under `~/.agent-repo-move/journal/<id>/`. If any step fails, everything already done
  is rolled back. `agent-repo-move undo [<id>]` reverts a finished move; files that
  changed after the move (a resumed session, new settings) keep those changes and only
  get their paths taken back. An interrupted undo can simply be run again.
- **Cross-volume moves** copy first and delete the original only after every other
  step has succeeded.
- **Conservative matching in shared files.** Global files that also hold other
  projects' records (`~/.claude.json`, prompt history, scheduled prompts) only change
  paths that end cleanly; the project's own transcripts also follow paths written in
  prose (`cd D:\work\MyApp && …`) unless a sibling like `MyApp copy` makes that
  ambiguous.
- **Large files stream.** Multi-gigabyte transcripts are rewritten line by line;
  unchanged lines are copied byte for byte.
- **Refuses** when the target exists, when one path is inside the other (links followed),
  or when a session was written in the last two minutes in the project or in a Claude
  folder its sessions would merge into (an agent may still be running — `--force`
  overrides).

Close agent sessions for the project first. With Hammoc, the project should have no open
session, terminal or runner; if it has script-runner records, restart Hammoc afterwards.
Close the Codex app if the thread index is locked.

## Options

```
--apply              execute (asks for confirmation unless --yes)
--yes, -y            no confirmation prompt
--already-moved      the folder was moved by hand; only fix the records
--minimal            only structural fields, not paths mentioned in conversations
--deep               scan every Codex rollout, not just indexed threads
--force              proceed even if a session looks active
--only <list>        claude,hammoc,codex,project,git
--home <dir>         operate on another home directory
--codex-home <dir>   Codex data folder (default: $CODEX_HOME, then <home>/.codex)
--claude-home <dir>  Claude Code config folder (default: $CLAUDE_CONFIG_DIR, then <home>/.claude;
                     a named folder also holds .claude.json — since 0.5.11; before, always ~/.claude)
--hammoc-home <dir>  Hammoc data folder (default: <home>/.hammoc)
--json               machine-readable plan / result
```

## Journal

```sh
agent-repo-move list               # every journaled move, newest first
agent-repo-move undo [<id>]        # revert the latest (or given) move
agent-repo-move forget [<id>]      # delete a finished move's backup; it can no longer be undone
```

The plan shows how large the undo backup will be (`backupBytes`). An apply whose
process died part-way is listed as **interrupted** and can be undone like any other. On a file
system that ignores case (Windows, macOS by default), a move that only changes the case of a
name (`MyApp` -> `myapp`) is one folder under two spellings: undo, and the rollback after a
failure, rename it back in place.
`forget` only deletes the backup of a finished move. A move still running, interrupted,
or rolled back or undone only part of the way — including an undo that was cut off,
which `list` still shows as `done` — is refused with `NOT_FINISHED` and keeps its
backup, so it can still be undone.

Undo finds the folder where the move put it — at the destination as given or, once a link on the
way to it is gone, at the real path it went to (`toEngine`) — and takes it back to the origin as
given while that still leads where the folder was, otherwise to the real path it had
(`fromEngine`), not to a new folder in place of a link that is gone. Before 0.5.7 a folder not at
the destination as given was passed over as never moved, and the records went back without it. A
folder at neither end of its destination, and not back either, is refused with
`MOVED_FOLDER_MISSING` before anything is taken back (the rollback after a failed apply reports it
as a failed step): bring the folder back, or the link on the way to it, and undo again. The
library's `undoFolderStep({ id })` tells, read only, where undo would find the folder, where it
would take it and what it would stop at.

A file changed after the move keeps its changes on undo, with `KEPT_LATER_CHANGES`, and one made
again after the move stays, with `KEPT_RECREATED`; their `path` is where the file is once the undo
is over, through the folders the undo took back (since 0.5.10; before, inside a folder taken back
after it). The rollback after a failed apply passes over a rename that never happened — its source
still there, whatever is at its destination — instead of stopping at `BOTH_PATHS_EXIST` (since
0.5.10).

## Library

```js
import { planMove, applyMove, undoMove, listMoves, forgetMove, formatPlan, MoveError } from 'agent-repo-move';

const plan = await planMove({ from, to }); // also: home, codexHome, hammocHome, force, …
console.log(formatPlan(plan));
if (!plan.blocked) {
  try {
    const { journalId, warnings } = await applyMove(plan, { log: (op, { index, total }) => {} });
  } catch (e) {
    if (e instanceof MoveError) console.log(e.code, e.journalId, e.rollbackIncomplete);
  }
}
```

TypeScript declarations ship in `src/index.d.mts`. Every exception the API throws is a
`MoveError` with a `code`; failed applies also carry `journalId` and
`rollbackIncomplete`.

## Codes

Plan notes (`{ code, level, provider, message, path?, from? }`), apply warnings
(`{ code, path?, message }`), undo progress / notes / failures and errors all carry a
machine-readable `code`. The English `message` is for people; it and each step's `label` name
places with this platform's separator (since 0.5.10; before, `\` in most of them everywhere).

| Area | Codes |
|---|---|
| Paths | `MISSING_ARGS`, `UNSUPPORTED_PATH`, `DEST_INVALID_CHARS`, `SAME_PATH`, `NESTED_PATH`, `SOURCE_NOT_DIR`, `DEST_EXISTS`, `SOURCE_STILL_EXISTS`, `DEST_NOT_DIR`, `UNKNOWN_PROVIDER`, `AMBIGUOUS_SPACE_SIBLING` |
| Activity | `RECENT_SESSION_WRITE` (Claude Code or Codex — see `provider`; `error` unless forced) |
| Apply | `PLAN_BLOCKED`, `PLAN_READ_FAILED`, `SOURCE_BUSY` (the folder is held open by another program), `FILE_BUSY`, `PERMISSION_DENIED`, `DISK_FULL`, `SOURCE_DELETE_FAILED` (cross-volume original left behind — a warning), `CODEX_DB_LOCKED`, `CODEX_DB_FAILED`, `FILE_KEPT_CHANGING`, `GIT_FAILED`, `APPLY_FAILED` |
| Merge / environment | `CLAUDE_SLUG_MERGE`, `CLAUDE_MERGE_CONFLICT`, `CLAUDE_JSON_MERGED`, `CLAUDE_JSON_UNPARSABLE`, `SQLITE_UNAVAILABLE`, `ZSTD_UNAVAILABLE`, `CODEX_DB_UNREADABLE`, `CODEX_TRUST_CONFLICT`, `GIT_UNAVAILABLE`, `GIT_MAIN_REPO_NOT_FOUND`, `GIT_SUBMODULE` |
| Guidance | `DOCS_MENTION_OLD_PATH` |
| Hammoc | `HAMMOC_SERVER_RUNNING`, `HAMMOC_RESTART_NEEDED`, `HAMMOC_RUNNER_DIR_CONFLICT` (runner records not moved), `HAMMOC_ARCHIVE_DIR_CONFLICT` (methodology archive not moved), `HAMMOC_GUARDED_DIR_CONFLICT` (guarded baseline not moved), `HAMMOC_LOCAL_DISABLED_CONFLICT` (turned-off local hooks and MCP servers not moved), `HAMMOC_OBSERVABILITY_CONFLICT` — each conflict with `from`, the record left in place |
| Journal / undo | `JOURNAL_CREATE_FAILED`, `JOURNAL_NOT_FOUND`, `NO_MOVE_TO_UNDO`, `NOT_UNDOABLE`, `MOVE_RUNNING`, `NOT_FINISHED`, `UNDONE`, `KEPT_LATER_CHANGES`, `KEPT_RECREATED`, `BOTH_PATHS_EXIST`, `MOVED_FOLDER_MISSING` (the folder the move moved is nowhere — undo refused), `UNDO_STEP_FAILED` |

Requires Node.js 22.13+ for the Codex thread index (`node:sqlite`); on older runtimes
the index is skipped with `SQLITE_UNAVAILABLE` and everything else moves. Compressed Codex
rollouts need Node.js 22.15+ (zstd); older runtimes leave them with `ZSTD_UNAVAILABLE`. No dependencies.

## License

Apache-2.0
