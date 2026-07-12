/**
 * Command scope helpers — the single source of truth for deciding whether a
 * slash command is "global" (available in every project) or tied to the current
 * project.
 *
 * A favorite's scope is DERIVED from where its command actually loads from at
 * render time, never from a stored flag: a user-global skill/command
 * (~/.claude/…), an installed plugin, or a built-in surfaces as global; a
 * project-local skill/command surfaces as project. This keeps the chip color and
 * the chip-bar/popup filtering honest — a project-only skill can never masquerade
 * as global, and it simply disappears in projects where its command isn't loaded.
 */

import type { SlashCommand } from '@hammoc/shared';

/** True when the command comes from a project-agnostic source. */
export function isGlobalCommandSource(cmd: SlashCommand): boolean {
  return cmd.scope === 'global' || cmd.scope === 'plugin' || cmd.category === 'builtin';
}
