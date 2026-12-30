# setup — the fixed setup interview (init asks these, verbatim)

> grovespec-init reads this and asks **exactly these questions, in this order, every time it runs** — first-time setup AND re-invocation (reconfigure). **Do not improvise new questions, reorder, or skip any.** A *fixed* interview is the point: every project gets configured the same way, and **nothing is decided silently**.
> - Ask with the host's question tool — **AskUserQuestion** in Claude Code, **request_user_input_async** in Codex (not `request_user_input`, which Codex refuses outside Plan mode) — discrete options + a free-form *Other*; put the recommended default first with a one-line why. Codex's tool returns no answer to the call: the answers arrive as the user's next message, so end the turn after asking and continue from there. A host with no question tool: present the same questions in chat and wait for the answers.
> - Write each answer to `.grovespec/config.yaml`.
> - **Q1 sets the language** — ask Q1 in the *detected* language, the rest in the chosen `config.language`. Q2–Q5 come as one question-tool call; **Q6 (structure profile) is asked on greenfield only**, as a second call once those answers are in.
> - Every option list ends with **맡기기 — GroveSpec이 고르기** (delegate); each **Write:** line says what it maps to. The test command is **not** asked (see the note after Q6 for why).

> **This is a FIXED questionnaire — the strings come from the machine; you do NOT compose them.**
> - **Q2–Q6: run `node .grovespec/bin/grovespec.mjs interview claude` in Claude Code, `… interview codex` in Codex** — it prints the questions as one JSON array in that host's question schema (`[Q2, Q3, Q4, Q5, Q6]`). **Paste its objects into the `questions` field byte-for-byte**: `[0]`–`[3]` in the first call (Claude Code's tool takes at most four), `[4]` alone in the second, greenfield only. The Claude form has every non-ASCII character already `\uXXXX`-escaped; the Codex form is plain UTF-8. The Codex form also carries each option's explanation inside the question text (its options are bare labels); the labels are identical in both forms, so the **Write:** lines map either. Don't re-type it, don't re-encode it, don't "fix" it. (Why the machine holds the strings: re-typing them corrupted single Korean characters in two separate runs — `가벼운`→`가버운`, `나뉩니다`→`나뉜니다` — by hand-encoding `\uXXXX` codepoints; a "copy, don't compose" warning stopped neither. Pre-escaped ASCII leaves no encoding step to get wrong.)
> - There is **no** separate preamble to write and **no** rephrasing — each question's explanation lives inside its text, so it shows with the buttons. Don't also write a chat preamble.
> - **Only when the confirmed language is not Korean do you translate**: decode the payload and translate faithfully — same meaning, same structure, same option order (recommended first).
> - **`Write:`** lines are instructions to *you* (how to fill config) — never shown to the user. (Q1 — language — is the one you compose, since it depends on the detected language.)

## Q1 — Working language → `config.language`
Detect first: `node .grovespec/bin/grovespec.mjs locale` → a code (`ko`/`en`/…) or empty. **Offer languages as words, never codes** — most people don't read `ko`/`ja`/`zh`. Map the code → its name *in that language* for display (`ko`→한국어 · `en`→English · `ja`→日本語 · `zh`→中文 · `es`→Español · …) and ask in the detected language. **Confirm — don't assume:**
- Detected → e.g. *"OS 언어가 **한국어**로 잡혔어요 — 이 언어로 진행할까요?"*; options are **words**, recommended first: **한국어 (추천)** · English · 日本語 · *(Other)* 다른 언어 직접 입력. (Drop whichever common alternate equals the detected one so it isn't listed twice.)
- Empty → no default; ask outright *"어느 언어로 진행할까요?"* with word options (**English · 한국어 · 日本語 · *(Other)***). **Never** silently English.
- **Show the word, store the code:** map the chosen word back to its code → `config.language` (한국어→`ko` · English→`en` · 日本語→`ja` · …); for a free-form *Other*, resolve the name to its code (fall back to the written name if you can't). Later skills read the code, not the word.

## Q2 — How often to ask → `disposition.ask`
Question + options = `interview` payload `[0]` — how often a product decision stops for the person (`FORMATS.md` *Three kinds of decision*: risky ones are always asked, GroveSpec's own never).

**Write:** 중요한 결정만 → `decisions` · 세부도 하나하나 → `details` · 거의 알아서 → `auto` · 맡기기 → `decisions`.

## Q3 — Problems found along the way → `disposition.found`
Question + options = `interview` payload `[1]` — what happens to a problem found outside the work at hand (a must-fix in the target is fixed whatever the answer).

**Write:** 기록만 하고 나중에 고르기 → `record` · 관련된 것은 같이 고치기 → `related` · 적극적으로 고치기 → `proactive` · 맡기기 → `record`.

## Q4 — Cost or thoroughness → `disposition.rigor` + the streaks
Question + options = `interview` payload `[2]`.

**Write:** 균형 → `balanced` · 가볍게 → `light` · 꼼꼼하게 → `thorough` · 맡기기 → `balanced`. Then derive one number N — never asked — and write it to `verify.find_streak`, `review.find_streak` and `review.plan_streak`:
- `light` → 1
- `balanced` → 1 if the model running init is the Claude 5.5 generation or newer (or an equivalent current frontier model), else 2
- `thorough` → 2

Never write `models`: every reviewer inherits the session model (a `models` block already in config was set by hand and stays). N is a default, not a lock — a person may edit the numbers in config. **Reconfigure re-asks Q2–Q4** and re-derives N; when it differs from the number in config, say the old and the new.

## Q5 — Edit-routing hook → `grovespec hooks install|remove`
Question + options = `interview` payload `[3]` — install the advisory routing hook: on each edit to the product (code and resources — anything outside GroveSpec's own files) it injects which node owns the file and whether the edit touches that node's Contract surface, and flags an edit made outside any GroveSpec step while the milestone is open. Never blocks; registered in **this project's** `.claude/settings.json` (Claude Code) and `.codex/hooks.json` (Codex) only; silenced by one config line, removed by one command.

**Write:** install or 맡기기 → run **`node .grovespec/bin/grovespec.mjs hooks install`** — the runtime merges the entry into both files (**never edit them by hand**). Each host then gates the new hook on the user's review — Claude Code asks at the next session; Codex runs it only once the project is trusted and the hook is approved in `/hooks`, and says nothing until then, so tell the user. That review is part of the install, not an error. Don't install → run `… hooks remove` too (with nothing registered it changes no hook file; a hook file it cannot read is refused — tell the user and go on). Either command also restores a `.grovespec/.gitignore` the bundle arrived without. **Reconfigure re-asks this** — re-running init is how the hook is toggled.

## Q6 — Structure profile → `profile` (greenfield only)
Question + options = `interview` payload `[4]`, in a second call — asked only when there is no code yet; then `[5]` (사람이 직접 쓰는 것) or `[6]` (개발자가 가져다 쓰는 것) by its answer, in a third call. Brownfield and reconfigure ask nothing here: the survey records the layout the code already has (`code-to-tree.md` §7) and `profile` stays empty. A profile is a recommendation — the person's own layout, or the one an engine or toolchain creates, always wins.

**Write:** 웹 서비스 → `web-service` · 게임 → `game` · 데스크톱 · 네이티브 앱 → `native-app` · 라이브러리 → `library` · SDK → `sdk` · 명령줄 도구 → `cli` · 맡기기 at either step → leave `profile: ""` (plan #0 picks it from the brief once explore has run, and says why in one line). A free-form answer ("a browser extension") → the closest profile, the difference noted for plan #0 to list as a deviation. init writes no structure itself: plan #0 writes `conventions.md` `### Structure` from the profile's `## Structure` once the stack is known (`grovespec-plan` `spec-to-tree.md` §5), covers its `## Start questions` in explore and orders the first milestones by its `## Recommended order`.

## Q7 — Posting work → `publish` (0.33.0)
Not in the `interview` payload — its options name this repository's remotes and branches. Read `git remote -v` and the current branch first, then ask one question, options built from what you found:
- **`<remote>/<branch>`에 자동으로 올림 (추천)** — the remote that already exists and the branch work happens on. Before recommending it, ask yourself whether a push there deploys anything (a CI/CD job that ships on push): if it may, recommend a separate branch for posting and say why — a push that deploys is a version, and versions are `grovespec-release`'s.
- **올릴 명령만 보여 주기** — `post` prints the `git push` and the person runs it.
- **올리지 않음 (로컬만)** — no remote, or the person keeps the work local.

**Write:** `publish.remote` · `publish.branch` (empty for local only) · `publish.auto` (`true` only for the first option) · `publish.deploys` (`true` when the person says a push there deploys). No remote at all → ask nothing and leave `publish` empty.

## Not a question — the test command (`review.test`) is auto-detected
The command that runs the project's tests is **mechanically determined by the stack** (Python → `pytest`, Node → `npm test`/`node --test`, Rust → `cargo test`, a `Makefile` target, …) — so it is **not** put to the human; making someone pick a derivable value is making them do the tool's job. Handle it automatically:
- **Brownfield** (code already exists) → init **detects** it during per-case prep (read `package.json` `scripts.test` / `pyproject`·pytest config / `Makefile` / `cargo`·`go` layout / etc.) and writes `review.test`. Only if nothing is clearly detectable, leave it empty.
- **Greenfield** (no stack yet at init) → leave `review.test: ""`; there is nothing to detect, the stack doesn't exist yet. The **first package's build** (`grovespec-package` §2b) **derives it from the stack** with its first tests and writes it back to config.
- **Ask the human only when it genuinely can't be determined** (no clear runner, or several equally-plausible ones) — and then as a *"이게 맞아?"* confirm with a concrete best guess, never a blank "what's your test command?".

## After the interview
Write every answer to `.grovespec/config.yaml`.
- **First-time setup** → continue init (§3 for existing code, then §4).
- **Reconfigure** (a GroveSpec project already exists) → config is now updated; **report what changed and stop** — do not recreate brief/tree/specs.
