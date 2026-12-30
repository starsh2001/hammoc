# Structure profile — native app or binary
<!-- A greenfield recommendation, read by plan #0 — brownfield maps the layout it finds and uses no profile. `## Structure` is copied into conventions.md `### Structure` (in config.language) with the example tree of this project's stack only, kept a pattern with its example names, never one entry per feature; a difference the person asks for goes under "Deviations", and the person's choice always wins. `## Start questions` are covered by plan #0's explore before the tree is laid. `## Recommended order` is plan #0's recommended order of milestones. `## Security checks` join the security checklist (`templates/security-checklist.md`) of a test or service version, and `## Version checks` are what grovespec-release adds to a service version's final check. Engine- and toolchain-agnostic on purpose: what sits inside the engine's or toolchain's own project folder follows that tool and its version; this profile places only what sits beside it. Roots follow config paths (src · tests · docs). -->

## Structure
- **`src/`** — the app's code in the layout its toolchain expects; the user interface kept apart from the logic it calls, so the logic is tested without a window.
- **`resources/`** — icons, images, sounds and copy; stand-ins in `resources/placeholder/` or with `.placeholder.` in their name (FORMATS.md "Placeholders").
- **`docs/`** · **`tests/`** · **`scripts/`**.
- **`packaging/`** — the installer, code signing and update settings. **`build/`** — build output, never committed.

## Start questions
- The operating systems and their oldest versions; the architectures.
- How it is installed and updated — an installer · a store · a single file · automatic updates.
- Whether it works offline; where it keeps data and settings; what it needs from the system (permissions, administrator rights, starting with the system).
- The first thing a person does in it — the main window or flow.
- Languages and accessibility (keyboard only, screen readers, scaling).
- Who signs it, and with which certificate.

## Recommended order
1. **Prototype** — the main window or flow on placeholder icons and copy.
2. **Packaging early** — an installer and signing that work on a clean machine, before the features pile up.
3. **Features**.
4. **Quality-up** — icons, images and copy to final.
5. **Versions** — in-house → test → service.

## Security checks
- Updates arrive signed, over an encrypted connection, from the product's own source.
- Libraries and plug-ins load only from the app's own folder (no search-path hijacking); permissions are asked for only when needed.
- Local data, settings and logs live in the user's own folder, readable only by them.

## Version checks
- The installer installs, upgrades over the last service version and uninstalls cleanly on each operating system named.
- The binaries are signed, and automatic updates find and apply this version.
