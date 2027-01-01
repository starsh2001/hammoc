<!-- Implementation notes, filled in as you build. May be empty. Headers are fixed; write content in the project's language (config.language). -->

## Glossary
{Always the same word for the same concept (search only works if the term is consistent). Define a term by its rule, never by listing its current members — a later package adds members and nothing updates this file.}
- {concept}: {the word used}

## Common Rules
{Global constraints. Cross-cutting *rules* go here too (shared *code* becomes a node — Principle 3).}
- {e.g. amounts are tax-inclusive, in whole won}
- {e.g. every screen checks auth before showing data}

### Structure
{Where code · tests · docs · resources · scripts · deploy files go, how modules split, where shared code goes. Greenfield: from the structure profile (.grovespec/templates/profiles/<config profile>.md) for this stack, then a "Deviations" list of what the person changed. Brownfield: the layout as found. The tree shows the pattern with one or two example names (`commands/  sync.py  …`), never one entry per feature.}
- Placeholders (stand-ins the product will replace) follow FORMATS.md "Placeholders": `.placeholder.` in the file name or a `placeholder/` directory, `PLACEHOLDER:` on a line of code or copy; the final spec goes in the Contract of the node that uses it.
