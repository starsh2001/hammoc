---
name: script-from-prompt
description: Turn a work plan from the conversation into a HammocScript (hm.js) and run it as a runner instance — draft the script, converge it to error-free with hammoc_runner_dry_run, confirm with the user, then spawn it via hammoc_runner_spawn. Use when the user asks to run a plan, loop, or task list as unattended batch work, or says things like "run this plan as a script" / "이 계획 스크립트로 돌려".
---

# Script From Prompt

Convert a plan that emerged in the conversation (a task list, a multi-step refactor, a story pipeline, a verify-fix loop) into a HammocScript and hand it to the script runner, so the work executes as an unattended runner instance instead of manual prompt-by-prompt driving.

## When NOT to Use

- Single-step work — just do it in the current session; a script adds nothing.
- Work that needs human judgment at every step — a runner instance is fire-and-forget; it pauses only on errors or an explicit user pause from the runner hub UI.

## Procedure

### 1. Decompose the Plan

Break the plan into discrete work items. Each `prompt()` call runs as one turn in a runner-owned engine session, so every prompt must be self-contained: state the goal, the completion criteria, and any context the session will not otherwise have. Decide the session topology:

- One session for related items that build on each other's context.
- A fresh `api.session()` per item when prior context would pollute the next one (cold-context work like reviews).
- `api.parallel` for independent branches.

### 2. Draft the Script

Write plain JavaScript against the API reference below — nothing else exists in the sandbox. Rules that matter:

- The script's completion value is its final expression / `return` value.
- Loop with ordinary `for`/`while`; exit early on a token in the response text (e.g. `if (String(res).includes('DONE')) break;`).
- Log progress with `api.log` at the START of every loop iteration or major step, with the counter in it (e.g. `api.log('story ' + (i + 1) + '/' + stories.length + ': ' + stories[i])`). The hub shows the latest log line as the instance's live progress, and the trace reads like a journal.
- Mind the **total call budget: 500 API calls per instance** — a loop whose iterations × calls exceed it error-pauses with `TOTAL_CALL_BUDGET_EXCEEDED`.

### 3. Converge with Dry Runs

Call `hammoc_runner_dry_run` with the draft (`source` inline; add `args` if the script reads `api.args`). The dry run executes the script against mock answers and reports ONE path — use it to shake out syntax errors, API misuse, and structural mistakes. Fix and re-run until the outcome is `completed` (or a pause that is clearly intentional). Do not spawn a script that has never dry-run clean.

### 4. Confirm, then Spawn

Show the user the final script and a short summary of the dry-run result (outcome, how many sessions/prompts the traced path used). Spawning is a side effect — get confirmation unless the user already said to run it right away. Then call `hammoc_runner_spawn` (`source` inline, same `args`, plus a short `label` saying what the plan does, e.g. `refactor-auth` — the instance shows as `refactor-auth #N` in the runner hub, session list and banners instead of an anonymous `ad-hoc #N`). The call returns the `instanceId` immediately and NEVER waits for the run. A run never waits for an approval: it works at Auto or Bypass. When this conversation already runs at one of them the run takes it; otherwise the launch's approval card asks the user to pick Auto or Bypass. If the spawn comes back refused because no level was picked, tell the user why and let them approve the launch on the card (or start it from the Script Runner tab) — do not retry in a loop.

### 5. Hand Off Observation

Register `hammoc_runner_wait` on the returned instanceId and end your turn — a self-contained completion report arrives as an injected turn when the instance settles. Tell the user where to watch live progress: the Hammoc web UI **runner hub** (instance list → detail trace, pause/resume/abort controls).

## HammocScript API Reference

The sandbox exposes exactly this surface. Anything not listed here does not exist in the isolate.

### `api` members

| Member | Signature | Notes |
|--------|-----------|-------|
| `args` | `args: unknown` | Invocation arguments (plain JSON) or `null` |
| `session` | `session(opts?: { id?: string; name?: string; fork?: SessionHandle; at?: string; engine?: 'claude' \| 'codex'; permissionMode?: 'default' \| 'acceptEdits' \| 'auto' \| 'bypassPermissions' \| 'plan' \| 'dontAsk' }): Promise<SessionHandle>` | No opts = a blank new session; `id`/`name` load an existing one; `fork: handle` opens a NEW conversation copied from that handle's Claude conversation (made by its first `prompt()`), up to the assistant message id `at` or, without `at`, its latest point (a codex origin is an error, `at` without `fork` is an error, an `at` the conversation does not hold fails that call before sending); `engine` picks the engine for a NEW session only (combining it with `id`/`name` is an error; `codex` needs the Codex CLI installed + authenticated on the server); `permissionMode` fixes the Claude session's permission mode at acquisition (any acquisition shape; codex sessions carry their own approval/sandbox axes instead — combining is an error). Absent = the run's level (Auto or Bypass, fixed when the run starts — a run never waits for an approval). Requesting a mode wider than the run level is a defined error |
| `run` | `run(name: string, args?: unknown): Promise<unknown>` | Run a saved script as a child instance; resolves to its completion value |
| `readProjectFile` | `readProjectFile(relPath: string): Promise<string>` | Read a file inside the project root |
| `parallel` | `parallel(branches: Array<() => Promise<unknown>>): Promise<unknown[]>` | Wait-all; branch values in order |
| `log` | `log(message: unknown): void` | Writes a trace journal line |

The `session` signature, verbatim (the `|` must be escaped inside the table above):

```ts
session(opts?: { id?: string; name?: string; fork?: SessionHandle; at?: string; engine?: 'claude' | 'codex'; permissionMode?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan' | 'dontAsk' }): Promise<SessionHandle>
```

### Session handle members (what `api.session()` resolves to)

| Member | Signature | Notes |
|--------|-----------|-------|
| `prompt` | `prompt(text: string): Promise<string>` | One turn; resolves to the response text |
| `saveAs` | `saveAs(name: string): Promise<void>` | Name the session for later `api.session({ name })` |
| `release` | `release(): Promise<void>` | Release the session early (instance end releases everything anyway — usually unnecessary) |

### Sandbox constraints

- **No dynamic code generation**: `eval` and `Function` exist but throw `SCRIPT_RUNNER_CODE_GENERATION_UNAVAILABLE`.
- **Total call budget**: 500 API calls per instance — exceeding it error-pauses the instance with `TOTAL_CALL_BUDGET_EXCEEDED`.
- **Serialized boundaries**: `api.args`, `run()` arguments and completion values cross the isolate boundary as plain JSON — functions, classes and host objects do not survive the trip.
- Standard ECMAScript built-ins (plus timers, `performance`, `crypto`) are available; there is no `require`/`import`, no filesystem beyond `readProjectFile`, no network.

## Without the MCP Tools (sessions not launched by Hammoc)

When the `hammoc_runner_*` tools are not available in this session — normal for sessions not launched by Hammoc — this is not an error. Degrade gracefully:

If this session WAS launched by Hammoc and the tools are still missing, the project may have its "runner" tool bundle turned off — tell the user that a person turns it on in Harness Workbench › MCP › Hammoc built-in tools.

1. Draft the script exactly as above and present it in chat.
2. Offer to save it as a project runner script (Hammoc convention: `.hammoc-scripts/<name>.hm.js`).
3. Tell the user how to run it: open the project in the Hammoc web UI → runner hub → new instance → paste the source (or pick the saved script) → dry-run → run.
