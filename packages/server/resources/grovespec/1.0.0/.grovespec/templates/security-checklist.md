# Security checklist — what a version's security review must answer

<!-- Read by grovespec-release for a test or a service version (an in-house version skips the security review). The reviewer answers every item for the scope — **holds** (with what it checked), **fails** (with a reproduction: the input, what happened), or **not applicable** (why, in one line) — and the answers go into the version's record. A failing item is a must-fix candidate for the defender (reviewers.md §The defender). The profile's `## Security checks` add the items its kind of program needs. A rough floor, not a full audit: what a careful reviewer would never skip. -->

1. **Secrets** — no key, token or password in the repository or its history; secrets come from the environment or a store, and never reach a log, an error message or a crash report.
2. **Transport** — anything secret or personal travels encrypted; certificate verification is never turned off; a plain connection happens only when the person chose it, with a warning.
3. **Input** — everything from outside is checked before use. List each place the product takes data from — every file it reads (its own data files too: a person or another program may have edited them), arguments, settings, environment, the network, another program's output — and feed each something malformed: the wrong shape, one field of the wrong type, a value out of range. Each ends in an error message, never a crash or a half-written file.
4. **Injection** — no shell command, query, template, or line of a settings file, CSV or log is built by pasting input into it: a value carrying a line break (`\n` or `\r`) or the format's separator cannot start a new entry; a path from input cannot leave the directory meant for it; nothing from outside is deserialized by a loader that can run code.
5. **Output** — text from outside is escaped where it is shown: terminal control sequences, HTML, file names.
6. **Who may do what** — where there are users or roles, every operation checks who asks, and the default is to refuse.
7. **Data at rest** — personal and sensitive data kept to what is needed, files readable only by their owner, writes that cannot leave a half-written file, a documented backup and restore.
8. **Dependencies** — known vulnerabilities checked with the ecosystem's audit tool, versions locked, licenses compatible with how the product ships.
9. **Limits** — sizes, counts and rates bounded, so a crafted input cannot exhaust memory, disk or time.
10. **Defaults** — debug switches off, no sample credentials, the safest option chosen when the person chose nothing.
11. **What ships is what was built** — signed or checksummed where the channel supports it; an update comes only from the product's own source.
