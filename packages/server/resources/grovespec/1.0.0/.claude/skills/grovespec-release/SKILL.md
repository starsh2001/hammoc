---
name: grovespec-release
description: Makes a version — in-house, test or service — when the person asks for one. It checks what that kind of version needs since the last version of the same kind (every kind no open must-fix defect and a product that installs and runs from a clean checkout; test adds a cold security review; service also no placeholders left, the final check and existing users' data still opening), fixes a defect a few lines close in place, hands everything bigger back to main as work, and records the version (grovespec release add) once every check passes. It never builds features. Use when the user says "make a version / release it / ship it / 버전 만들자 / 인하우스 버전 / 테스트 버전 / 서비스 버전 / 출시하자", or when `grovespec next` offers a version.
---

# grovespec-release

The workflow is **init → [main ⇄ release]** (METHODOLOGY §6). A version is the person's to start; this step checks it and records it. What it cannot pass goes back to main as hardening or quality-up work, and the person starts the version again once that work is built.

> **Language**: read `config.language` (`node .grovespec/bin/grovespec.mjs lang`) and write every reply, record and issue in it. These files are English; your output is not.

> **Runs happen on the person's machine** (`FORMATS.md` "The person's machine"): every install, run and experiment here is bounded, owned and cleaned up.

## 1. Which version
- **The kind** — `inhouse` (the team or the company uses it) · `test` (testers outside the team) · `service` (anyone). Ask when the person did not say, with a recommendation from the state: `grovespec placeholders` shows none → service; some remain → test.
- **The name** — what the person calls it (`1.0.0`, `beta-2`, …); suggest the next one from `node .grovespec/bin/grovespec.mjs release list`.
- **The scope** — `node .grovespec/bin/grovespec.mjs release last <kind>`: the anchor of the last version of this kind. The checks read `<anchor>..HEAD`; `none` means the whole product (its first version of this kind).
- **A retry** — `<paths.review>/release-<kind>-attempt.md`, when it exists, is the last attempt that did not pass: its anchor and what it handed back. Then the checks read what changed since that anchor, plus each handed-back item, which must now be closed.
- Claim the tree first: `node .grovespec/bin/grovespec.mjs claim tree version`; refused → stop and say who holds it.

## 2. The checks

| check | inhouse | test | service |
|---|---|---|---|
| no open must-fix issue (`critical` · `high` — `grovespec followups`) | ✓ | ✓ | ✓ |
| the suite passes (`grovespec test milestone`), and the product installs and runs its documented main path from a clean clone | ✓ | ✓ | ✓ |
| security review — one wave of cold reviewers | | ✓ | ✓ |
| no placeholders (`grovespec placeholders`) | | the count, reported | ✓ |
| final check — licenses and notices, deploy defaults (no debug switch, no sample credentials), backup and restore, operating docs | | | ✓ |
| data and settings the last service version wrote still open | | | ✓ from the second |

- **The security review** spawns cold reviewers as `grovespec-review` does (`../grovespec-review/references/reviewers.md` §Spawning) — the `security` lens (`lens-brief.md`), its brief the security checklist (`.grovespec/templates/security-checklist.md`) plus the profile's `## Security checks`, answering every item **holds · fails · not applicable** with its evidence; and for a service version a second reviewer whose brief is the final check's items — over the scope, with the brief's invariants. The answers go into the version's record. **One wave**, never a second: what it misses, the next version's check sees. Findings are classified by `reviewers.md` §Categories; must-fix candidates go to the defender in one batch (`reviewers.md` §The defender).
- **The profile's checks**: for a service version, the final check also runs the `## Version checks` of `.grovespec/templates/profiles/<config profile>.md` (none when `profile` is empty — a brownfield project's own release practice, recorded in `brief.md`, stands in).
- **The compatibility check**: check out the last service version's anchor in a temporary worktree, let it write its data and settings the documented way, then run this version on them. A product that stores nothing says so in the record.

## 3. What the checks found
- **A few lines close it and nothing is left to decide** — a failing check item or a finding, must-fix or record (a traceback on malformed input → the error message the checklist's Input item asks for) → fixed here: a test that reproduces it, a `SPEC-N: fix — <what>` commit with a Change Log line, then the suite again. The defender's ruling decides only whether the version waits for what is not fixed here.
- **Anything bigger** → an issue (`grovespec issue add --source "release — <kind> <name>" …`, the severity by `FORMATS.md` "Issues" after the defender's ruling). Placeholders need no issue: `grovespec placeholders` is their list, and their replacement is quality-up work.
- **A failing security item among them that is not must-fix** (a crash on a hand-edited data file, a pathological input) → the person decides before the version is recorded: **ship it as a known limitation**, or **harden first** — it is handed back as hardening work and the version waits. Recommend hardening when this request asked for it ("harden", "fix what should be fixed before a release") or the version is a service version; otherwise the known limitation. Auto takes a hardening recommendation; shipping a known security limitation accepts a risk, so it is always asked (`FORMATS.md` *Three kinds of decision*). Record the answer in the version's record or the attempt file.
- **Something was handed back** → the version is not made. Write `<paths.review>/release-<kind>-attempt.md` (frontmatter `anchor: <HEAD>`; the body lists what was handed back), commit it as `release <kind> <name>: not passed — <what is handed back>`, release the tree (`node .grovespec/bin/grovespec.mjs claim release tree`), and close with the next instruction: `grovespec-plan` (hardening · quality-up).
- **Two attempts in a row for the same version whose second hands back only what the first one's fixes introduced** → stop for the person: keep fixing · make the version with the limits stated · take the feature out of it. Never recommend keeping fixing.

## 4. Record the version
Every check passes → `node .grovespec/bin/grovespec.mjs release add <kind> <name> --body <file>`, the body naming the scope, each check and its result, and the known limitations it ships with. The runtime refuses while a package is open, a must-fix issue is open, or — for a service version — a placeholder remains. Delete the attempt file if there is one, commit as `release <kind> <name>: <one line>`, then release the tree: `node .grovespec/bin/grovespec.mjs claim release tree`. A tag is the person's: offer `git tag <name>`.

## 5. Report
In the step-report shape (`FORMATS.md` "The step report"): the kind and name, the scope, each check and what it found, what was fixed in place, what was handed back, and the next instruction the person can give now.
