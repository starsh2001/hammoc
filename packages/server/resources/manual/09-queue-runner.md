## 9. Queue Runner

> **Now the Script Runner (Story 55.5, 2026-09).** The Queue Runner was reworked into the **Script Runner** (§17). The job is the same — unattended batch runs that drive sessions for you — but the script is now JavaScript (HammocScript) instead of `@`-directives. This chapter is the bridge for readers (and old links) looking for the queue: what it was, and what each part of it became.

The Queue Runner was Hammoc's first batch automation system: a per-project **Queue tab** where you wrote `@`-directive scripts (`@new`, `@loop`, `@jumpif`, `@pauseword`, …), saved them as templates, and ran them as one sequential queue with status badges and a lock banner. Its line-by-line format made loops, jumps, and conditions into special commands; the Script Runner replaces that format with a real language, and adds dry runs, parallel branches, and resumable instances on top. The queue-specific surfaces — the Queue tab, the `@`-directive format, queue templates (including the PRD story extraction dialog, §11.6), the `hammoc_queue_*` MCP tools, and the `queue-from-prompt` skill — were all replaced by their Script Runner counterparts below.

**What each part became:**

| Queue Runner | Script Runner (§17) |
|---|---|
| Queue tab | **Script Runner** tab — the runner hub (§17.1) |
| Queue script (one prompt or directive per line) | HammocScript: plain JavaScript with the `api` object (§17.9) |
| A prompt line | `await session.prompt("…")` |
| `@new` | a fresh `api.session()`; `@new codex` → `api.session({ engine: 'codex' })` (§17.7) |
| `@save` / `@load` | `session.saveAs(name)` / `api.session({ name })` |
| `@loop` / `@end`, `@label` / `@jumpif` | ordinary JavaScript loops and `if` branches |
| `@pauseword`, `on_exceed="pause"` | check the response in code and `throw` — the instance stops as error-paused, ready to inspect and resume (§17.3) |
| Pause / resume / abort, editing remaining items while paused | instance lifecycle controls, including edit-and-resume (§17.3) |
| Queue lock banner on the session | the runner banner above the conversation (it no longer locks input — you can type at any time) and the runner badge in the session list (§17.4) |
| Queue templates and `{story_num}`-style variables | saved scripts with declared parameters (§17.5) |
| Queue generation from PRD stories | **story launcher** (§17.6) |
| `hammoc_queue_*` MCP tools, `queue-from-prompt` skill | `hammoc_runner_*` MCP tools (§12.21), `script-from-prompt` skill (§17.8) |
| Auto-resume of a queue after a usage limit | auto-resume of a runner instance (§13.24) |

For the simplest case — "run these prompts one after another in my session" — you do not need a script at all: that is the **prompt chain** (§2.9), which existed alongside the queue and is unchanged.

**Your old queue files:** `.qlaude-queue` files are preserved unchanged wherever they lived (read-only history — nothing reads them anymore). To convert one, rewrite each directive with the table above; the translation is mechanical — prompt lines become `await session.prompt(…)`, `@loop … on_exceed="pause"` becomes a bounded `for` loop that `throw`s when it runs out, and `{variables}` become declared parameters (§17.5).
