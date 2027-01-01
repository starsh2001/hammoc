/**
 * Shared standalone file-rewind mechanism (Epic 32 — Story 32.5).
 *
 * `rewindSessionFiles` is the SINGLE billing-neutral rewind primitive that BOTH
 * conversation engines delegate to — `ChatService` (SDK mode) and `CliChatEngine`
 * (CLI / subscription-pool mode). It was extracted verbatim from the mechanism
 * Story 32.3 placed in `ChatService.rewindFiles` so the `--session-id`+`--resume`
 * footgun guard lives in exactly one place (no comment drift, no chance a later
 * edit re-adds `sessionId` to one engine but not the other).
 *
 * Why CLI mode may reuse an SDK `query()` here even though Epic 32 exists to keep
 * conversation streaming OFF the SDK billing path: **rewind is a file-checkpoint
 * operation with no model call — 0 tokens.** The throwaway query is resumed only to
 * drive its file-rewind control request, and its prompt is a streaming input that
 * yields NO message until the rewind is done (`silentPrompt`). That matters: the SDK
 * writes a *string* prompt to the engine's stdin as a user message the moment the
 * query is created — iterator consumed or not — so the old `query({ prompt: '' })`
 * ran a real, billed model turn (`(no content)` + the whole conversation) on every
 * preview/apply and appended an empty user record + the model's reply to the JSONL
 * (RU-01.1.2 v2 verify21 신규-A; measured RU-02 v2 verify5 ⓐ–ⓓ). A silent input
 * sends nothing, so no turn starts and no user/assistant record is written. It must
 * stay open until the rewind returns: an input that ends at once makes the SDK close
 * the engine's stdin before the control request is answered.
 *
 * This is therefore the documented exception to the 32.4 rule "the CLI engine does
 * not spawn the SDK directly": it is allowed precisely because it costs nothing.
 * It is also the ONLY programmatic rewind path — interactive claude exposes no
 * non-interactive rewind flag (`claude --help`: only `--resume`/`--continue`/
 * `--fork-session`/`--session-id`), its `/rewind` command is a full-screen ANSI
 * picker, and the SDK control-protocol rewind is headless-stream-json only.
 *
 * [Source: packages/server/src/services/chatService.ts (32.3 mechanism);
 *  docs/stories/32.5.story.md#AC1-AC3; node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts:2290-2300]
 */

import { query, type RewindFilesResult, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { createLogger } from '../utils/logger.js';
import { resolveBundledBinaryPath } from '../utils/bundledBinaryModelSupport.js';

const log = createLogger('fileRewind');

/**
 * A streaming prompt that yields no message and ends only when `end()` is called —
 * the query's control channel stays usable while no user turn is ever sent.
 */
function silentPrompt(): { prompt: AsyncIterable<SDKUserMessage>; end: () => void } {
  let end!: () => void;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  // eslint-disable-next-line require-yield -- yields nothing on purpose: the prompt stays open, sending no user turn, until end()
  async function* nothingUntilEnded(): AsyncGenerator<SDKUserMessage, void> {
    await ended;
  }
  return { prompt: nothingUntilEnded(), end };
}

/**
 * Rewind tracked files for `sessionId` to their state at `messageUuid`. `dryRun`
 * previews the change (returns file stats) without writing. Returns the SDK's
 * `RewindFilesResult` verbatim (`canRewind` + optional `error`/file stats) so the
 * `session:rewind-files` handler maps it to the wire identically for either engine.
 *
 * @param cwd Project working directory — locates the session JSONL + tracked files.
 */
export async function rewindSessionFiles(
  params: { sessionId: string; messageUuid: string; dryRun?: boolean },
  cwd: string | undefined,
): Promise<RewindFilesResult> {
  const { sessionId, messageUuid, dryRun } = params;
  const input = silentPrompt();
  const rewindQuery = query({
    prompt: input.prompt,
    options: {
      resume: sessionId,
      cwd,
      pathToClaudeCodeExecutable: resolveBundledBinaryPath() ?? undefined,
      enableFileCheckpointing: true,
      // Do NOT pass sessionId here — CLI rejects --session-id combined with
      // --resume unless --fork-session is also set. resume: sessionId already
      // identifies the session.
    },
  });

  try {
    const result = await rewindQuery.rewindFiles(messageUuid, { dryRun: !!dryRun });
    log.info(`rewindFiles result: canRewind=${result.canRewind}, filesChanged=${result.filesChanged?.length ?? 0}, insertions=${result.insertions ?? 0}, deletions=${result.deletions ?? 0}`);
    return result;
  } finally {
    // Finish the silent input (so the SDK's input pump returns instead of waiting
    // forever), then tear the throwaway query down.
    input.end();
    try { rewindQuery.close(); } catch { /* best-effort */ }
  }
}
