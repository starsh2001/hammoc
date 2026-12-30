# Structure profile — library
<!-- A greenfield recommendation, read by plan #0 — brownfield maps the layout it finds and uses no profile. `## Structure` is copied into conventions.md `### Structure` (in config.language) with the example tree of this project's stack only, kept a pattern with its example names, never one entry per feature; a difference the person asks for goes under "Deviations", and the person's choice always wins. `## Start questions` are covered by plan #0's explore before the tree is laid. `## Recommended order` is plan #0's recommended order of milestones. `## Security checks` join the security checklist (`templates/security-checklist.md`) of a test or service version, and `## Version checks` are what grovespec-release adds to a service version's final check. Roots follow config paths (src · tests · docs). -->

## Structure

- **One public surface.** A single entry module (`__init__.py`, `index.ts`, the public types of the assembly) exports what users import. Everything else is internal (`_internal/`, `internal/`, `internal` access) and may change without notice.
- **Code by concept.** One module per concept the library offers (`parse/`, `format/`). A concept splits when it holds two things a user would name separately.
- **Shared code** the concepts use goes in the internal `shared/`, never exported.
- **No side effects on import**: no global state, no I/O, no configuration read when the library is loaded.
- **Tests mirror code**: `tests/<concept>/` for each concept; tests of the public surface import it the way a user would, from the entry module only.
- **Examples** in `examples/`, each runnable and run by the test suite.
- **Docs and specs** in `docs/`, user-visible changes in `CHANGELOG.md`. **Scripts** in `scripts/`. **Packaging** (package metadata, build config) at the root.

Python
```
pyproject.toml
src/textkit/
  __init__.py           # the public surface
  parse/  _lexer.py  _parser.py
  format/  _writer.py
  _internal/shared.py
tests/parse/test_parser.py
tests/test_public_api.py
examples/  docs/  scripts/
CHANGELOG.md
```

TypeScript / Node
```
package.json            # "exports": "./dist/index.js"
src/
  index.ts              # the public surface
  parse/  lexer.ts  parser.ts
  format/  writer.ts
  internal/shared.ts
tests/parse/parser.test.ts
tests/public-api.test.ts
examples/  docs/  scripts/
CHANGELOG.md
```

C# / .NET
```
TextKit.sln
src/TextKit/
  TextKit.csproj
  Parse/  Parser.cs  Lexer.cs (internal)
  Format/  Writer.cs
  Internal/Shared.cs
tests/TextKit.Tests/Parse/ParserTests.cs
examples/  docs/  scripts/
CHANGELOG.md
```

## Start questions
- Who uses it, from which languages and runtime versions.
- The three calls a user makes first — written as the code they would write.
- Errors (exceptions or values), threading and I/O expectations.
- The compatibility promise (semver, the oldest runtime supported) and where it is published.

## Recommended order
1. **API design** — the public surface first, as the code a user writes; the person approves it.
2. **Implementation with tests**, concept by concept.
3. **Docs and examples**.
4. **Versions** — in-house → test → service.

## Security checks
- No network access, global state or file writes the caller did not ask for.
- Inputs are validated at the public surface; errors never echo secrets the caller passed in.

## Version checks
- The public API compared with the last service version: a breaking change only with a major version and a migration note.
- The examples run against the packaged library, not the source tree.
