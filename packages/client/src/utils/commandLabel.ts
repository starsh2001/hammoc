/**
 * Command label helpers for favorites management lists.
 *
 * A slash command carries two names: the full invocation (`command`, e.g.
 * "/mytools:sub:foo", "/ops:deploy") and a short display name (`name`, the last
 * path segment — "foo", "deploy"). The short name is not unique: a nested or
 * plugin command shares it with a root command. A list where the user picks which
 * favorite to remove or move must tell them apart, so it shows the full invocation
 * next to the short name whenever the short name alone does not already spell it
 * (RU-11.2 v2 #39). The chip bar uses the same rule for its accessible name and
 * swaps in the full invocation when two chips' short names collide (RU-03.3 v2 #35).
 */

import type { SlashCommand } from '@hammoc/shared';

/** The full invocation to show beside the short name, or null when the short name already is it. */
export function commandFullNameHint(cmd: SlashCommand): string | null {
  const bare = (s: string) => (s.startsWith('/') ? s.slice(1) : s);
  return bare(cmd.name) === bare(cmd.command) ? null : cmd.command;
}

/** Accessible name for a favorite row: the short name plus the full invocation when they differ. */
export function commandAccessibleLabel(cmd: SlashCommand): string {
  const hint = commandFullNameHint(cmd);
  return hint ? `${cmd.name} (${hint})` : cmd.name;
}
