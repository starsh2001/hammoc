---
name: grovespec-next
description: Runs the next GroveSpec step for you — asks the runtime which package (or tree-wide step) is due and which phase, invokes that ONE skill, and stops. Its last line is NOTHING_TO_WORK when nothing can proceed without you, so a queue runner or loop can stop on it. It stops at decisions, never at stages — a gate that came out clean with nothing to decide is taken on the record (approved_by machine, never counted as your approval) and the loop goes on; it stops only where a decision is genuinely yours (an ambiguous requirement · a product behavior or scope choice · accepting an unmet requirement), asked with the issue, the options, their impact and a recommendation. How often it asks follows config `disposition.ask` (decisions · details · auto); "auto" in the same invocation ("자동으로", "그냥 진행해", "next auto") takes recommended options for that run; risky decisions (deleting data, security, anything irreversible) always stop. Use when the user wants to "do the next thing / just keep going / continue the build / grovespec next / 다음 작업 진행 / 알아서 이어서 해줘 / 자동으로 진행 / 다음 단계 실행", or wants one repeatable command to drive the build from a script.
---

# grovespec-next

Runs **one** step — the one that is due — and stops. You don't have to know which package or which skill; the runtime does.

> **Language: read it first.** Read `language:` from `.grovespec/config.yaml` (or `node .grovespec/bin/grovespec.mjs lang`) and write **every** reply in that language. These files are English; your output is not.

## What it is
A driver over the step skills, and nothing more: **it carries no rules of its own** — each step's rules live in its skill. One step per invocation is what keeps each session bounded (WORKFLOW §5): a package's build and its review share one session (the reviewers are cold subagents); its fix is a new one.

## What stops the loop: a decision, never a stage
The rule and the shape of the ask are `FORMATS.md` "The step report" (*A decision, not a stage*): the person is stopped only where a decision is genuinely theirs, asked as **the issue · the options · each option's impact · the recommended one**. A gate that came out clean inside the agreed requirements is not a decision: its verdict is recorded and the build goes on.

**A clean gate is taken on the record by the skill that sealed it, in that turn**: review ends a clean pass with `pin` → its commit → `grovespec approve WP-N`, recorded `approved_by: machine` — never the person's approval; `status` names it until someone runs `grovespec ratify WP-N`. `next` names that same approve only for a record left sealed but untaken (an interrupted turn); run it exactly as the skill would and commit as `approve WP-N: <goal>`. Never edit a status by hand.

## Two modes — from `disposition.ask`
Which decisions stop the loop is `FORMATS.md` *Three kinds of decision*: GroveSpec's own never, risky ones always, product ones per `disposition.ask` (absent = `decisions`).
- **Ask** (`decisions` · `details`): each product decision of that tier stops for the person — asked through the host's question tool, the loop waiting for the answer.
- **Auto** (`disposition.ask: auto`, or "auto" in *this* invocation): use `next --auto`; the step takes a decision that carries a recommended option, recording what it took and why, and stops only at a risky decision or a question with no defensible recommendation.

In both modes:
- **Only clean.** `approve` refuses an escalated record or one with open issues. Approving past a finding is deleting it — report the refusal, don't route around it.
- **Open must-fix items are ordinary progress** (`WP-N fix`); **`escalated` is the person's** — and means only that a cycle spent its budget, or one fix failed twice.
- **The tree gate stays the person's in every mode** — a decomposition is a scope choice. So does plan's disposition table.
- **Put off is an issue.** A request the person puts off, or one that arrives between steps, is recorded with `grovespec issue add --type improvement --severity medium --source request` — never worked by the loop.
- **A step resumes where its record stands** — a new session is a new context, not a new sweep.

Say the mode when you call a step skill: **ask** — put each decision of the tier to the person; **auto** — take marked recommendations and record them, stop on a risky decision or a question with no recommendation.

## 1. Check the floor
`node .grovespec/bin/grovespec.mjs validate` — non-zero → **stop**: state the problems, then close with `NOTHING_TO_WORK — validate: <the first problem>`. This is the **one** place that token is written without a `next` answer to read it from.

## 2. Ask what's due
`node .grovespec/bin/grovespec.mjs next` (auto mode: `next --auto`). Its answers, and what you run:

| `next` answered | run |
|---|---|
| `next: tree → grovespec-plan (the decomposition gate)` | `grovespec-plan` §Tree gate |
| `next: tree → grovespec-init (the survey fidelity gate)` | `grovespec-init` §Fidelity gate |
| `next: align — …` | `grovespec-revise` §C on the hotfix commits it names |
| `next: WP-N start → grovespec-package (model: m)` | `grovespec-package` §1 · §1a — the scope gate and the behavior gate, then the build |
| `next: WP-N build → grovespec-package (model: m)` | `grovespec-package` §2 |
| `next: WP-N review → grovespec-review` | `grovespec-review` |
| `next: WP-N fix → grovespec-fix` | `grovespec-fix` |
| `next: WP-N review → grovespec approve WP-N (…)` | the approve command — a sealed clean gate left untaken |
| `next: retro — …` | `grovespec-retro` |
| `next: plan — …` | `grovespec-plan` |
| `nothing runnable — …` · `nothing decidable — …` | **stop** — §4 |

The model in a package answer is the session's — a driver that can choose one opens the session with it. An answer may also list packages waiting on you, held by another worktree, or closed on a branch not merged here; carry those into your report.

Take its answer as given. **Don't re-derive the pick.** Only the user naming a package overrides it.

## 3. Run that one step
Invoke the named step in this session — never as a subagent (review and the tree gate spawn cold reviewers, and nesting degrades them to a warm self-check). It owns everything from here. Then run:
- `validate` — if the step broke something, say so.
- **`grovespec next` again, with the SAME flags as §2** — its answer, not your reading, decides §4's last line.

## 4. Report, then the final line
Run `node .grovespec/bin/grovespec.mjs claim end` (harmless when the step already ended it). The step's own closing (`FORMATS.md` "The step report") *is* the report — add only what the driver knows. When nothing ran, say in that shape what is waiting on the person.

Then the last line — **read it off the `grovespec next` you just ran**:

| that run answered | your last line |
|---|---|
| `nothing runnable — …` · `nothing decidable — …` | exactly `NOTHING_TO_WORK — <the reason it gave>` |
| any `next: …` | **no final line** — end with that `next: …` so the loop keeps going |

A `nothing runnable` line that offers a version (`— a version when you are ready: grovespec-release …`) is passed on to the person as an option. Never start it from here: a version is the person's to start.

One exception: **a decision you put to the user is still unanswered when your turn ends** (asked in your closing because the host has no question tool). Then close with `NOTHING_TO_WORK — waiting on you: <the issue>`. A question asked through the host's question tool never ends on the token.

Not reasons to stop: a step recommending a new session (`@new` in the loop *is* that session) · a gate the machine took · an issue the step filed.

**Write that token nowhere else in the reply** — a loop substring-matches the whole response.

## Looping it
```
@loop max=20 until="NOTHING_TO_WORK"
  @new
  grovespec next
@end
```
`@new` per iteration gives each step a fresh session. Ask mode stops at every decision that is the person's — that is the method working — and at nothing else. Auto runs further and hands back `approved_by: machine` packages and recorded decisions that resurface until a person ratifies (METHODOLOGY §9).
