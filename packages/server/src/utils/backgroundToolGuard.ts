import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';

/**
 * Hammoc invariant: an `end_turn` signal must mean "every piece of work this turn
 * started is finished". A tool-level `run_in_background: true` Bash call breaks
 * that — the shell detaches, the turn ends while the process is still running, and
 * the eventual completion notification has no open turn to land in. The fallout is
 * the same in every engine: queue/chain advance to the next item too early, the
 * session shows "done" while work is still live, and "완료" notifications fire
 * prematurely. SDK and CLI engines diverge on how (or whether) they cope, so rather
 * than rely on per-engine grace timers we forbid the background flag outright at the
 * shared permission gate — keeping `end_turn = done` true for both engines.
 *
 * Long-lived processes (dev servers, test launchers) are still possible: detach them
 * at the OS level (`Start-Process` on Windows, `nohup … &` elsewhere) so the shell
 * call returns immediately and is never tracked as a pending turn task, then manage
 * them by PID. That path does NOT set the tool flag, so it falls through this guard.
 *
 * Returns a deny `PermissionResult` when the call must be blocked, or `null` to let
 * the normal permission flow continue. Intentionally narrow: only the `Bash` tool's
 * background flag is blocked — background sub-agents (Task/Agent) are out of scope.
 *
 * Placed at the very TOP of every `canUseTool` (before bypass auto-approve branches)
 * so the block holds across all permission modes that route through the callback.
 */
export function denyBackgroundBash(
  toolName: string,
  input: unknown,
): PermissionResult | null {
  if (
    toolName === 'Bash' &&
    typeof input === 'object' &&
    input !== null &&
    (input as { run_in_background?: unknown }).run_in_background === true
  ) {
    return {
      behavior: 'deny',
      message:
        'Background execution (run_in_background) is disabled in Hammoc. Re-run this ' +
        'command in the foreground. If it is a long-lived process (a server, watcher, ' +
        'or test launcher), start it detached at the OS level instead — `Start-Process` ' +
        'on Windows or `nohup … & ` elsewhere, redirect its output to a log file, and ' +
        'capture the PID for later cleanup — but never use the run_in_background flag.',
    };
  }
  return null;
}
