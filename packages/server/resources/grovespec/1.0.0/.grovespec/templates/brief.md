---
name: "{project name}"

---

<!-- The blank line above the closing `---` is load-bearing: without it a Markdown renderer turns the frontmatter into this document's biggest heading. Headers are fixed. Write the content in the project's language (config.language) — plain words, no coined terms; a person should read this at a glance and say "yes, that's right" (→ FORMATS.md "How the prose is written" · "How it reads when rendered" · "Layout"). -->

## Direction
{What you're building, and why. 2-3 sentences.}

## Scope
- Does: {core areas}
- Doesn't: {deliberately left out}

## Risks
{Only what's visible up front. Say "where it might break," not "what to build."}
- {e.g. payment and inventory totals can drift out of sync}

### Invariants
{Rules that must hold across the whole product, drawn from the risks above. One line each, checkable from outside. Every review checks the diff against them.}
- {e.g. a private item never shows up in any count, export or notification seen by someone else}
