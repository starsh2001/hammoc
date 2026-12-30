# Structure profile — game
<!-- A greenfield recommendation, read by plan #0 — brownfield maps the layout it finds and uses no profile. `## Structure` is copied into conventions.md `### Structure` (in config.language) with the example tree of this project's stack only, kept a pattern with its example names, never one entry per feature; a difference the person asks for goes under "Deviations", and the person's choice always wins. `## Start questions` are covered by plan #0's explore before the tree is laid. `## Recommended order` is plan #0's recommended order of milestones. `## Security checks` join the security checklist (`templates/security-checklist.md`) of a test or service version, and `## Version checks` are what grovespec-release adds to a service version's final check. Engine- and toolchain-agnostic on purpose: what sits inside the engine's or toolchain's own project folder follows that tool and its version; this profile places only what sits beside it. Roots follow config paths (src · tests · docs). -->

## Structure
- **The engine's project folder** — whatever the engine or framework creates, with its own layout and version rules; inside it, follow the engine. conventions.md names the engine and its version.
- **`resources/`** — the source resources the engine imports: art and audio sources, fonts, copy. Stand-ins go in `resources/placeholder/` or carry `.placeholder.` in their name (FORMATS.md "Placeholders"); a stand-in inside the engine's folder carries the same mark.
- **`docs/`** — the spec and the design notes (concept, levels, balance).
- **`tests/`** — tests of the game rules that run without the engine: keep the rules in plain code the engine calls. Engine-run tests where the engine provides them.
- **`scripts/`** — build, export and resource conversion. **`build/`** — build output, never committed.

## Start questions
- The genre and two or three reference games — to calibrate the feel, never to copy.
- The core loop in one sentence, and how long one session lasts.
- Platforms and input (keyboard and mouse · gamepad · touch); single player or multiplayer.
- Content size for the first version — levels, characters, items.
- The look (art style references, resolution, orientation) and the sound (music mood, effects).
- Languages, and what save data keeps.
- The performance floor — frame rate on the weakest device it must run on.
- Where it ships, and who makes the art and the sound: the person · a generation tool whose output the person approves · the agent.

## Recommended order
1. **Direction** — the core fun in one sentence and the style references; the person picks.
2. **Prototype** — the core loop playable on placeholder art and sound; the person plays it.
3. **Resource plan** — every resource the game needs, its spec (size, format, style) in the Contract of the node that uses it, and who makes it.
4. **Vertical slice** — one small part (a level, a screen) at final quality, to see the target look early: art and sound added only at the end drift from what the person had in mind.
5. **Features** — systems, levels, UI; new resources start as placeholders.
6. **Quality-up** — the remaining placeholders replaced by final resources.
7. **Versions** — in-house play → a test version for outside players → a service version.

## Security checks
- Online play: the server decides outcomes — a client's word is never trusted for scores, items or currency; saves and leaderboards are validated.
- User content and mods are loaded without letting them run code outside what the game allows.
- Third-party SDKs (ads, analytics, payments) and the data they collect are known and disclosed; every asset's license allows how the game ships.

## Version checks
- Resources in the formats the engine expects, consistent sizes per kind, audio peaks below −1 dBFS with similar loudness across effects, fonts that cover every language shipped.
- A build for every platform named, started once on each.
- The performance floor met on the weakest device named.
- The store's or host's own requirements (ratings, icons, screenshots) when it ships to one.
