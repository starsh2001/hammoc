---
id: t{NNN}          # zero-padded to at least 3 digits: t001, t042, t1000 — granted by the
                    # allocator (.weavedoc-state/id-sequences.json), never by max+1 scanning
claim: "{one-sentence fact}"
source: m{N}                      # mirrors the primary evidence's material (truth apply keeps it so)
tags: [{tag1}, {tag2}]
provenance: stated                # stated | adopted | derived — who authored the value
# as_of: "{phase/date}"           # required for time-varying claims (나이·학년·소속·상태)
# derived_from: [t{M}, m{M}]      # required when provenance: derived
# assumptions: ["{premise stated in no material}"]   # every unstated anchor of a derivation
# full_text: true                 # the primary quote IS the fact (a lyric, a clause): read as current content
# SCHEMA 4: this is the card `weavedoc truth apply <change.json>` writes — frontmatter only, no body.
# Its quote and place live in truths/evidence/t{NNN}.json, its past in truths/history/t{NNN}.jsonl;
# .weavedoc/templates/truth-change.json is the change file, and a card is never written by hand.
# A card that exists IS the current fact — there is no status field. The value changed? A `put` on the
# same id (the old card goes to its history). An undecided disagreement? It lives in
# .weavedoc-state/conflicts.json until the user rules, and never wears a card.
---
