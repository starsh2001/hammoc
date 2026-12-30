# Structure profile — command-line tool
<!-- A greenfield recommendation, read by plan #0 — brownfield maps the layout it finds and uses no profile. `## Structure` is copied into conventions.md `### Structure` (in config.language) with the example tree of this project's stack only, kept a pattern with its example names, never one entry per feature; a difference the person asks for goes under "Deviations", and the person's choice always wins. `## Start questions` are covered by plan #0's explore before the tree is laid. `## Recommended order` is plan #0's recommended order of milestones. `## Security checks` join the security checklist (`templates/security-checklist.md`) of a test or service version, and `## Version checks` are what grovespec-release adds to a service version's final check. Roots follow config paths (src · tests · docs). -->

## Structure

- **Code by command.** One module per command under `commands/` — it reads the parsed arguments and calls the logic. The logic lives in feature modules beside it (`sync/`, `report/`) that know nothing of arguments or the terminal, so tests call them directly.
- **Splitting.** A feature splits when it holds two things a person would name separately, or two commands need different parts of it.
- **Shared code** that two or more features use goes in `shared/`, which never imports a feature or a command.
- **Entry points.** One: `cli` (or `main`, `__main__.py`, `Program.cs`) parses the arguments and dispatches to a command. The installed command name is the package name.
- **Output and exit codes** are decided in the command layer only; feature code returns values or raises errors.
- **Tests mirror code**: `tests/<feature>/` for each feature; end-to-end tests that run the built command in `tests/e2e/`.
- **Resources** the tool ships (templates, default config) in `resources/`, found relative to the installed program, never the working directory.
- **Docs and specs** in `docs/`, usage in the README. **Scripts** in `scripts/`. **Packaging** (build and release config) at the root or in `packaging/`.

Python
```
pyproject.toml          # [project.scripts] tool = "tool.cli:main"
src/tool/
  cli.py  __main__.py
  commands/  sync.py  report.py
  sync/  planner.py
  shared/  paths.py
  resources/default.toml
tests/sync/test_planner.py
tests/e2e/
docs/  scripts/
```

TypeScript / Node
```
package.json            # "bin": { "tool": "dist/cli.js" }
src/
  cli.ts
  commands/  sync.ts  report.ts
  sync/  planner.ts
  shared/  paths.ts
resources/default.json
tests/sync/planner.test.ts
docs/  scripts/
```

C# / .NET
```
Tool.sln
src/Tool/
  Program.cs  Tool.csproj
  Commands/  SyncCommand.cs  ReportCommand.cs
  Sync/  Planner.cs
  Shared/  Paths.cs
  Resources/default.json
tests/Tool.Tests/Sync/PlannerTests.cs
docs/  scripts/
```

## Start questions
- Who runs it and on which operating systems; how it is installed.
- The commands and the one a person runs first; what a typical session looks like.
- Its configuration (files, environment variables) and where it keeps state.
- Output for people and for scripts (plain text · JSON), and the exit codes a script relies on.

## Recommended order
1. **One command end to end** — parsed, run, printed, tested.
2. **The remaining commands**.
3. **Packaging** — installs on a clean machine.
4. **Versions** — in-house → test → service.

## Security checks
- Arguments and file names are never passed through a shell; terminal output of outside text is escaped.
- Files it writes, and its configuration and credential files, are readable only by the owner.

## Version checks
- It installs from its package on a clean machine and runs from any working directory.
- `--help` and the exit codes match the documentation.
