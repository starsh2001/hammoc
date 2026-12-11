import type { ChatServiceConfig, EngineMode, EngineProvider } from '@hammoc/shared';
import { CLI_ENGINE_MODE_BLOCKED } from '@hammoc/shared';
import type { ChatEngine } from './chatEngine.js';
import { ChatService } from './chatService.js';
import { CliChatEngine } from './cliChatEngine.js';
import { CodexChatEngine } from './codexChatEngine.js';

/**
 * Single creation point for conversation engines (Epic 32 seam; provider-aware
 * since Epic 41, Story 41.2).
 *
 * Every conversation-path engine instance is created *only* through this factory
 * — there is deliberately NO parallel factory (Epic 41 hard constraint: the seam
 * is elevated in place, session creation stays a single channel).
 *
 * Routing is PROVIDER-FIRST (which conversation engine: `'claude' | 'codex'`),
 * then — for Claude only — the existing transmission-mode sub-switch
 * (`'sdk'` = Agent SDK persistent stream, `'cli'` = CLI PTY + session JSONL).
 * The two axes are orthogonal and do not multiply: Codex has exactly one
 * headless path, so `mode` is meaningful only on the Claude branch (callers on
 * a future Codex path still pass their resolved mode; the Codex branch ignores
 * it). See the `EngineProvider` doc in `@hammoc/shared` for the vocabulary lock.
 *
 * Story 41.2 invariant: every production call site passes `'claude'`, so the
 * `'codex'` branch is unreachable until the 41.3 adapter lands — the Claude
 * branch preserves the exact prior sdk/cli routing, making this elevation a
 * zero-behavior-change refactoring.
 *
 * ISSUE-132: the `'cli'` leg of the Claude sub-switch is CLOSED — see the guard
 * below. The sub-switch and the CLI engine stay in place so the mode can be
 * re-opened by a single flag flip.
 */
export function createChatEngine(provider: EngineProvider, mode: EngineMode, config: ChatServiceConfig): ChatEngine {
  switch (provider) {
    case 'claude':
      switch (mode) {
        case 'sdk':
          return new ChatService(config);
        case 'cli':
          // ISSUE-132 — CLI transmission mode is blocked at the spawn path.
          // This is the LAST gate, not the first: the normal path never reaches
          // here because `resolveEngineMode` already reads a stored 'cli' back
          // as 'sdk'. Anything that still arrives with an explicit 'cli' came
          // from outside the settings chain (a hand-edited config that bypassed
          // the resolver, a direct API/tool call), and it gets a loud refusal
          // rather than a silent SDK substitution — the caller asked for a
          // specific engine and must learn it did not get it.
          //
          // The engine below is deliberately LEFT INTACT. To revive CLI mode,
          // flip `CLI_ENGINE_MODE_BLOCKED` in shared (see its doc for the full
          // list of gates); nothing here needs rewriting.
          if (CLI_ENGINE_MODE_BLOCKED) {
            throw new Error(
              'CLI transmission mode is disabled in this build (ISSUE-132): the Claude subscription/billing policy it was built for was reverted, and the mode is no longer maintained. Use the SDK engine — clear `engineMode` / `engineModeOverride` from your settings to stop requesting it.',
            );
          }
          return new CliChatEngine(config);
        default: {
          // Exhaustiveness guard: if EngineMode gains a member, this stops compiling
          // until the new mode is handled above.
          const exhaustive: never = mode;
          throw new Error(`Unknown engine mode: ${String(exhaustive)}`);
        }
      }
    case 'codex':
      // Story 41.3: the Codex app-server adapter. The `mode` param is ignored on
      // this branch by documented orthogonality — Codex has exactly one headless
      // path, so the sdk/cli transmission sub-switch stays Claude-only.
      return new CodexChatEngine(config);
    default: {
      // Exhaustiveness guard: if EngineProvider gains a member, this stops
      // compiling until the new provider is handled above.
      const exhaustive: never = provider;
      throw new Error(`Unknown engine provider: ${String(exhaustive)}`);
    }
  }
}
