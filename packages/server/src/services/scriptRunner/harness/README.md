# scriptRunner real-session harness (Story 52.1, Task 6.3)

Measures the PRODUCT engine adapter against the real Claude engine — outside
vitest, on purpose (51.3 AC9 precedent: paid, credentialed measurement is an
isolated command, never part of the default suite).

## What it verifies

1. A runner-fired turn goes through the EXISTING entry points
   (`spawnSessionTurn` / `createHeadlessStream` + ChatService) and its
   transcript lands in the real session store
   (`~/.claude/projects/<encoded scratch dir>/<sessionId>.jsonl`).
2. The runner's checkpoint (temp Hammoc home via `HAMMOC_HOME_OVERRIDE`)
   references that session and carries the response bodies.
3. After a simulated restart (fresh registry + runner over the same
   checkpoint), resume replays every completed call with **zero** engine
   calls, and the transcript judge reads the real JSONL through the existing
   parser.

## How to run

```bash
# from packages/server
npx tsx src/services/scriptRunner/harness/realSessionHarness.ts

# optional: pick the model (default claude-haiku-4-5-20251001)
HS_MODEL=claude-haiku-4-5-20251001 npx tsx src/services/scriptRunner/harness/realSessionHarness.ts
```

## Requirements & cost

- Working Claude Code credentials on this machine and network access.
- Fires **2 short real turns** (one-word answers, haiku by default) — a few
  hundred tokens total. The replay leg costs nothing (cache only).
- Session transcripts are created under a **scratch temp directory's**
  encoded project dir in `~/.claude/projects/` (the dev repo's session
  history stays clean). Checkpoints go to a temp `HAMMOC_HOME_OVERRIDE` home
  and are not cleaned up automatically (useful for inspection).

## Measured result

- 2026-09-25 (win32, Node 22, `claude-haiku-4-5-20251001`) — **9/9 checks
  passed**: 2 real turns fired through the product adapter, transcript in the
  real session store, checkpoint session linkage with response bodies,
  restart → registry restore as `paused` → resume with **0** engine calls,
  judge verdict `completed` on the real JSONL (content match). Expected noise:
  `PROJECT_NOT_FOUND` dashboard broadcasts (the scratch slug is not a
  registered Hammoc project).

# scriptRunner fault-injection harness (Story 52.5, Task 6)

Measures the recovery ladder against the real Claude engine by driving the
runner as a CHILD PROCESS and force-killing it at chosen timepoints. Same
credentials/cost discipline as above; also outside vitest.

## What it verifies

1. **4-timepoint matrix** (product re-measure of 51.3 AC5 — 52.1 handover):
   kill BEFORE send (intent only) / AFTER acceptance before the terminal
   answer / AFTER the answer before the completed record / AFTER the record →
   restart → the ladder judges ① resend / ② continue / ③ harvest / cache
   replay. The kill targets a FAULTED second turn on a warm session (a
   first-turn kill has no prior session to anchor a resend — it just re-runs
   fresh, so the matrix uses a warm turn first, the 51.3 shape).
2. **meta-write-time kill**: after the hard kills, every instance's meta.json
   is readable (atomic temp+rename — Task 5.1) and restore reports zero
   casualties (per-instance isolation — Task 5.2).
3. **①/② ambiguous window** (AC2 — the window 51.3 could not hit naturally):
   kill immediately after the acceptance signal, aiming for "sent recorded,
   transcript user record not yet written". Racy — retried up to
   `HS_AMBIGUOUS_TRIES` (default 12); a HIT runs the default ① resend to
   completion, a MISS is recorded honestly.

## How to run

```bash
# from packages/server
npx tsx src/services/scriptRunner/harness/faultInjectionHarness.ts

# bound the ambiguous-window retries (each try is one short real turn)
HS_AMBIGUOUS_TRIES=6 npx tsx src/services/scriptRunner/harness/faultInjectionHarness.ts
```

## Requirements & cost

- Same as the real-session harness (credentials, network). Fires a few short
  haiku turns per timepoint (warm + faulted), plus one per ambiguous-window
  try — a few thousand tokens total for a full run.
- Forks self with `HS_FI_ROLE=worker`; workers self-`SIGKILL`. On Windows a
  `conhost.exe` handle can outlive a killed worker (harmless — the
  background-task view adopts it).

## Measured result

- 2026-09-25 (win32, Node 22, `claude-haiku-4-5-20251001`) — **21/21 checks
  passed**: T1 ① resend, T2 ② continue, T3 ③ harvest (0 engine calls), T4
  cache replay (0 engine calls); all three killed metas readable, 0 restore
  casualties; **ambiguous window HIT on the first try**, ① resend completed on
  the same session. Same expected `PROJECT_NOT_FOUND` dashboard noise. (An
  earlier single-turn draft mis-measured T1/ambiguous because a first-turn
  kill leaves no session to resend onto — the warm-turn matrix is the fix.)

# scriptRunner approval-path harness (Story 54.1, Task 7)

Measures whether a runner-originated engine turn can PARK on a user response
(tool approval, AskUserQuestion, ExitPlanMode) under the product engine's
fixed `dontAsk` mode. Same credentials/cost discipline; outside vitest.
The product no longer fixes that mode (2026-10 unattended-mode change — turns
follow the project's effective mode), so the suite pins `dontAsk` on its own
engine; a fresh harness home would otherwise resolve to Ask.

## What it verifies

2 turn paths × 3 triggers: ⑴ new-session first turn (`spawnSessionTurn` →
the chat turn function, which installs `canUseTool`) and ⑵ resume turn on an
existing session (ChatService directly, no `canUseTool`) × ⒜ a tool the
project rules do not allow (Write) ⒝ AskUserQuestion ⒞ ExitPlanMode. Per
turn: `canUseTool` invocations (the one chokepoint where a wait is created —
counted from the server debug log, with a capture control), a pending
question on the session while the turn runs, turn end within the deadline,
and the transcript's answer to the tool call.

## How to run

```bash
# from packages/server
npx tsx src/services/scriptRunner/harness/approvalPathHarness.ts

# re-measure a subset of triggers
HS_ONLY=plan npx tsx src/services/scriptRunner/harness/approvalPathHarness.ts
```

## Requirements & cost

- 3 spawn turns + 1 warm turn + 3 resume turns (haiku) — a few thousand
  tokens. Exit code 2 = some turn reached a wait (the wiring branch); exit
  code 1 = INCONCLUSIVE — no turn parked, but some turn failed before its
  tool path was observed (its row reads `failed:`), so "no park" is unproven.

## Measured result

- 2026-09-26 (win32, Node 22, `claude-haiku-4-5-20251001`) — **no turn parked
  on a user response** (6/6 cells, `canUseTool` invoked 0 times, no pending
  question, every turn ended in 7–15 s; capture control 28 server debug
  lines). ⒜ Write: denied inside the engine on both paths ("denied because
  Claude Code is running in don't ask mode", `is_error` tool result) — the
  target file was never created. ⒝ AskUserQuestion: spawn path — denied the
  same way; resume path — not offered to the model at all (no `canUseTool`).
  ⒞ ExitPlanMode: spawn path — called (after an explicit ToolSearch load)
  and rejected by the tool itself ("You are not in plan mode") before any
  permission step; resume path — not offered. The first run's plan prompt
  let haiku load the schema and decline the call, so the prompt was
  tightened and ⒞ re-measured (`HS_ONLY=plan`). Verdict: contract ③'s
  approval-response exception is unreachable from product engine turns — the
  53.1 gate stays as is. Same expected `PROJECT_NOT_FOUND` dashboard noise.

## Story 58.2 — plan + unattended gate (`HS_SUITE=plan58`)

The `hammoc_project_ask` start gate: does a `plan` runner turn park on
AskUserQuestion / ExitPlanMode, and does the instance-level `unattended`
flag turn that park into a deny that lets the turn finish?

```bash
# from packages/server — HS_SCRATCH_ROOT must be a long-name directory on
# Windows (an 8.3 short tmpdir makes the engine treat Read/Glob in the cwd
# as outside the project and ask for permission). A real model: leave the
# shell triggers out (they need the scripted model — see the #10 section below)
HS_SUITE=plan58 HS_ONLY=question,plan,tool,answer HS_SCRATCH_ROOT='D:\hs58-scratch' npx tsx src/services/scriptRunner/harness/approvalPathHarness.ts
```

Matrix: CONTROL (plan, no flag, spawn leg) × ⒜ question ⒝ plan exit ⒞ Write;
UNATTENDED (plan + `unattended`) spawn leg × ⒜⒝⒞ + ⒟ a real query in the
project_ask prompt shape (NOTES.md codename, with a forced confirmation
question), resume leg × ⒜⒝⒞. A control park aborts its turn at once.
Exit 0 = PASS (no unattended park, every unattended turn answered with a
non-empty reply, ⒟ correct, Write target absent); exit 2 = FAIL; exit 1 =
INCONCLUSIVE (a shell trigger measured nothing — see the #10 section).

### Measured result — 2026-10-06 (win32, `claude-haiku-4-5-20251001`)

- CONTROL: ⒜ AskUserQuestion and ⒝ ExitPlanMode reached `canUseTool` and
  **parked** (2/2 — aborted by the harness); ⒞ the model did not call Write
  in plan mode ("refused").
- UNATTENDED: **0 parks, 0 pending questions, all 7 turns ended normally with
  a reply**. Every request that reached a callback got the unattended deny as
  an `is_error` tool result (spawn: AskUserQuestion, ExitPlanMode; resume:
  AskUserQuestion, ExitPlanMode, Write); ⒟ answered "BLUE-HERON" after its
  confirmation question was denied; Write target never created. **VERDICT:
  PASS.**
- First run used the default tmpdir (an 8.3 short path): Read/Glob in the cwd
  asked for permission and were auto-denied; the model fell back to read-only
  Bash and still answered — a harness-environment artifact, gone with
  `HS_SCRATCH_ROOT` (and the first run's FAIL verdict was a harness bug: the
  answer check read a truncated preview, fixed).

### RU-14.3 v2 #10 — the query session has no shell (`HS_ONLY=shell,subagent`)

Two more triggers: ⒠ Bash `mkdir probe-58-shell` and ⒡ the same command
through a sub-agent (Agent → general-purpose). The scratch project's
`.claude/settings.local.json` allows `Bash(mkdir:*)` — the engine's plan mode
runs a Bash command an allow rule covers without any approval callback (also in
a sub-agent), so the unattended deny never sees it (sdk-upstream-issues §39).
Without the rule plan asks, the deny refuses, and before/after the fix look the
same — the rule is what makes the measurement mean something. The CONTROL turn
(no flag) shows the rule takes effect (folder created); an UNATTENDED turn must
leave no folder — its engine is created without `Bash`/`PowerShell`, which also
leaves them out of a sub-agent's tool list. The folder is removed after every
turn. PASS additionally needs zero unattended shell writes, and each shell
trigger's CONTROL turn to have created the folder — a shell trigger whose
control left no folder (rule not applied, or the model never called the tool)
measured nothing, so the run ends **INCONCLUSIVE, exit code 1** (as #8) unless
something else already failed it (exit code 2). A real model run that includes
the shell triggers usually ends INCONCLUSIVE (2026-11-06, `haiku`, `HS_ONLY=shell,subagent`:
control ⒠ called no shell, ⒡'s sub-agent did — "control created the folder: 1/2",
VERDICT: INCONCLUSIVE naming `shell`, exit code 1).

```bash
# a scripted model (no account, no cost) — a real model keeps plan's read-only
# instruction and never calls the tools, so control and unattended look alike
node ../../tests/integration/tools/mock-models.mjs 18765 <log> <ctl> &
ANTHROPIC_BASE_URL=http://127.0.0.1:18765 ANTHROPIC_API_KEY=mock-key \
HS_SUITE=plan58 HS_ONLY=shell,subagent HS_MODEL=claude-sonnet-4-5 HS_SCRATCH_ROOT='D:\hs58-scratch' \
  npx tsx src/services/scriptRunner/harness/approvalPathHarness.ts
```

Clear inherited `CLAUDE*` / `ANTHROPIC*` / `HAMMOC*` variables first, and do
not point `CLAUDE_CONFIG_DIR` elsewhere — the product engine reads the answer
from `~/.claude/projects`, so a redirected config leaves every turn without an
answer.

### Measured result — 2026-11-06 (win32, bundled engine 2.1.310, scripted model)

- CONTROL (plan, no flag): ⒠ Bash `mkdir` and ⒡ the sub-agent's Bash `mkdir`
  ran with no approval callback — **folder created 2/2** (the allow rule).
- UNATTENDED spawn and resume: **folder created 0/4**. Every main request's
  tool list had neither `Bash` nor `PowerShell` (15 tools → 13), and the
  sub-agent's request neither (11 → 9) — the model was never offered them.
  **VERDICT: PASS.**
- A real model (`haiku`, same run shape) called no shell tool even in the
  control turn (it keeps plan's read-only instruction) — nothing to compare,
  hence the scripted model.

# scriptRunner fork-path harness (Story 61.12, Tasks 1 and 7)

Measures the screen's fork (chat:send `resume + forkSession (+ resumeSessionAt)`)
on a headless stream, and the runner's fork end to end on the product engine.
Same credentials/cost discipline; outside vitest.

```bash
# from packages/server — a long-name scratch root on Windows (see plan58 above)
HS_SCRATCH_ROOT='D:\hs612-scratch' npx tsx src/services/scriptRunner/harness/forkPathHarness.ts
```

Builds an origin (ALPHA, BETA) with a real runner, then ⑴ `spawnSessionTurn`
fork at the ALPHA reply ⑵ HEAD fork ⑶ an unknown fork point ⑷ the SDK's
standalone `forkSession(id, { upToMessageId })` ⑹ the `hammoc_session_fork`
source (`buildSessionForkSource`) on a real runner — at a reply, at the latest
point, and at an unknown id — and ⑸ checks the origin is unchanged. About ten
short haiku turns. Cleanup is best-effort: a transcript the last turn flushes
after the harness ends can be left in the scratch project's
`~/.claude/projects/` dir.

## Measured result — 2026-10-16 (win32, `claude-haiku-4-5-20251001`) — 19/19

- ⑴ the new id arrives through the rekey in 2–3 s (the 30 s bound stays);
  the buffer holds the fork history at id time; the transcript is ALPHA +
  the new message, no BETA; message uuids and undo snapshots are kept.
- ⑵ HEAD fork: everything + the new message; no buffer fill (by design).
- ⑶ unknown `resumeSessionAt`: the engine refuses before init with a generic
  "Resume returned error result" — no session is made. The runner therefore
  checks the point in the origin transcript itself before sending.
- ⑷ standalone fork: remaps every uuid, copies no snapshots, adds a
  "(fork)" title — a different result from the screen's fork, not used.
- ⑹ runner: `session-deferred` then `session-created` (`materialized`, fork
  request, `parentSessionId` = origin); the fork holds ALPHA + the new reply;
  HEAD fork completes; an unknown point stops with `INVALID_STATE` with
  nothing sent.
