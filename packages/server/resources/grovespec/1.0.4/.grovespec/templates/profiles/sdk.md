# Structure profile — SDK
<!-- A greenfield recommendation, read by plan #0 — brownfield maps the layout it finds and uses no profile. `## Structure` is copied into conventions.md `### Structure` (in config.language) with the example tree of this project's stack only, kept a pattern with its example names, never one entry per feature; a difference the person asks for goes under "Deviations", and the person's choice always wins. `## Start questions` are covered by plan #0's explore before the tree is laid. `## Recommended order` is plan #0's recommended order of milestones. `## Security checks` join the security checklist (`templates/security-checklist.md`) of a test or service version, and `## Version checks` are what grovespec-release adds to a service version's final check. Engine- and toolchain-agnostic on purpose: what sits inside the engine's or toolchain's own project folder follows that tool and its version; this profile places only what sits beside it. Roots follow config paths (src · tests · docs). -->

## Structure
- **`src/`** — the SDK, one package per language or platform it ships for (`src/<language>/`), inside each the toolchain's own layout and the public API kept apart from the internals.
- **`samples/`** — small programs that use the SDK the way a developer would; each builds and runs.
- **`docs/`** — the spec, the API reference and the guides.
- **`tests/`** — tests of the public API per package, and tests that build and run the samples.
- **`packaging/`** — what publishes each package (a package registry, an engine's package format). **`scripts/`** — build and release scripts.

## Start questions
- Who integrates it, into what kind of program, on which platforms and languages.
- The three things a developer does first with it — written as the code they would write.
- The API's style: synchronous or asynchronous, errors as exceptions or values, naming.
- Keys, network access and what it collects (telemetry) — and what it never does.
- The compatibility promise: versioning, the oldest platform versions supported, how a breaking change is announced.
- Where it is published and how a developer installs it.

## Recommended order
1. **API design** — the public surface first, as the code a developer writes; the person approves it.
2. **A minimal sample** that uses that API end to end.
3. **The implementation**, package by package.
4. **Docs and samples per feature**.
5. **Versions** — in-house → a test version for early adopters → a service version on the public registry.

## Security checks
- API keys and tokens never appear in samples, logs or error messages; tokens are kept in each platform's secure storage.
- Network calls are encrypted with certificate verification on; telemetry is off by default or disclosed with a way to turn it off.
- Inputs are validated at the public surface of every package.

## Version checks
- The public API compared with the last service version: a breaking change only with a major version and a migration note.
- Every sample builds and runs against the packaged SDK, not the source tree.
- Each package installs from the registry format it publishes to, with its license and notices.
