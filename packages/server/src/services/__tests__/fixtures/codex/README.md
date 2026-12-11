# Codex test fixtures (Story 41.3)

Test-local copies of redacted wire samples from the Story 41.1/41.3 live spikes.
Copied here because vitest include globs are `src/**`-scoped — do not reach
across the repo to `tests/integration/fixtures/` from unit tests.

| File | Provenance |
|------|-----------|
| `appserver-wire-lines.jsonl` | Server→client JSON-RPC lines selected from `tests/integration/fixtures/codex-spike/run5-appserver-live.jsonl` (initialize/thread-start responses) and `run6-resume-probe.jsonl` (resume response, turn lifecycle, commandExecution item lifecycle, approval ServerRequest, tokenUsage, legacy-mirror sample). The final `error` notification line is the app-server model-rejection envelope quoted in `tests/integration/codex-upstream-contract.md` (AC2 → Error event envelope, run4 sibling capture). All lines redacted (`<user>`, no tokens). |
| `rollout-snippet.jsonl` | Redacted line samples from a real `~/.codex/sessions/**/rollout-*.jsonl` produced by the 41.3 Task 1 probe (envelope `{timestamp,type,payload}`: session_meta / turn_context / response_item user·assistant·function_call·function_call_output / event_msg). |

codex-cli 0.107.0, captured 2026-07-13.
