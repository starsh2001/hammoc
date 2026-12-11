---
name: snippet-on-the-fly
description: Capture a repeated prompt pattern as a reusable Hammoc %-snippet — create it with hammoc_snippet_create and optionally run it right away with hammoc_snippet_inject. Use when the user wants to make a prompt reusable ("make this reusable", "이거 스니펫으로 만들어") or when you notice the same prompt pattern recurring and it is worth proposing.
---

# Snippet On The Fly

Turn a prompt pattern the user keeps typing into a Hammoc %-snippet: a parameterized prompt template stored as a plain markdown file, invocable in chat as `%name arg1 arg2`. Create it mid-conversation and it is usable immediately — a self-reinforcing loop (capture → reuse → refine).

Two ways in:
- **Asked**: the user says "make this a snippet" / "this again, but reusable".
- **Noticed**: the same prompt shape has occurred 2–3 times in the conversation with only a few values changing. Propose capturing it — do not create it unprompted.

## Snippet Format

A snippet body is markdown with placeholders:

| Placeholder | Meaning |
|-------------|---------|
| `{arg1}` … `{argN}` | Positional arguments, filled from the invocation. **Single-line values only** |
| `{context}` | One free-form multi-line block, for data that does not fit an argument |
| `---` on its own line | Splits the body into multiple prompts, run sequentially as separate turns |

Rules (existing Hammoc limits — do not exceed):
- Name: `[A-Za-z0-9._-]+`
- Body: max 100KB
- Invocation in chat: `%name value1 value2` — arguments are space-separated (double-quote multi-word values); multi-line context goes below a `---context` marker line

## Procedure

### 1. Extract and Parameterize the Pattern

Identify what stays fixed across repetitions (the template) and what varies (the parameters). Replace single-line variables with `{arg1}`..`{argN}` in order of appearance; route multi-line variable data through one `{context}` block. If the pattern is really a fixed sequence of prompts, separate them with `---` lines.

Keep the template faithful to what the user actually typed — polish wording only where repetition made it inconsistent.

### 2. Pick a Name and Check for Collisions

Propose a short kebab-case name. Call `hammoc_snippet_list` and check it against existing snippets in all scopes — **creation never overwrites an existing snippet**, so on collision propose a different name (or, if the existing snippet already serves the purpose, read it with `hammoc_snippet_read` and say so instead of duplicating).

### 3. Confirm, then Create

Show the user the proposed name, the body, and what each `{argN}` stands for. Skip the confirmation only if the user explicitly said to just create it.

Create with `hammoc_snippet_create`:
- `scope` defaults to `project` (stored in the project's `.hammoc/snippets/`). Use `user` (global, `~/.hammoc/snippets/`) only when the user states the pattern applies across projects.
- The `bundled` scope is read-only — snippets cannot be created there.

### 4. Optionally Run It Immediately

If the user wants the current instance executed with the values at hand, call `hammoc_snippet_inject` with `name`, positional `args` (single-line each), and `context` for multi-line data. The resolved prompts are pushed onto the session's prompt chain and run as follow-up turns.

The chain has an existing item cap (default 50, user-configurable in Settings) — if the snippet resolves to more prompts than fit, the tool fails with a clear error naming the limit; tell the user rather than retrying blindly.

### 5. Teach the Invocation

Close by showing the chat usage so the loop sticks:

```
%<name> <arg1> "<multi word arg2>"
---context
any multi-line context goes here
```

Arguments are space-separated on the invocation line — double-quote multi-word values (`\"` for literal quotes). A `---context` line after the arguments starts the context block: everything below it feeds `{context}`. Without that marker, extra lines are tokenized as more positional arguments, not context.

## Without the MCP Tools (sessions not launched by Hammoc)

When the `hammoc_snippet_*` tools are not available in this session, this is not an error — snippets are plain files and the file **is** the source of truth:

If this session WAS launched by Hammoc and the tools are still missing, the project may have its "snippet" tool bundle turned off — tell the user that a person turns it on in Harness Workbench › MCP › Hammoc built-in tools.

1. Create the file directly: `<project>/.hammoc/snippets/<name>.md` (project scope) or `~/.hammoc/snippets/<name>.md` (user scope), containing exactly the body from step 1. Check for an existing file first — never overwrite one.
2. Immediate injection has no file-based equivalent; instead tell the user to type `%<name> …` in the Hammoc chat input to use it.
