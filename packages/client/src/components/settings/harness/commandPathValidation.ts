/**
 * Story 28.5 AC5(a): the path rules of a slash-command file under the commands root —
 * shared by the new-command dialog and the copy dialog's rename, so the two never
 * disagree (RU-11.1.1 v2 #22, verify9 new-A). Mirrors the server's
 * `commandRelativePathSchema` / `commandDirectoryPathSchema`.
 */

/** Why a command path is refused — each reason has its own message. */
export type CommandPathError = 'required' | 'reserved' | 'trailing' | 'segment';

// eslint-disable-next-line no-control-regex
const RESERVED_RE = /[\\<>:"|?*\x00-\x1F]/;
const TRAILING_RE = /[. ]$/;

/**
 * Checks a `/`-separated path without its `.md` (a directory, or a file path before
 * the extension is added) — so `abc.` is a trailing dot, not `abc..md`'s `..`.
 */
export function validateCommandPath(path: string): CommandPathError | null {
  if (!path) return 'required';
  // The server refuses `..` anywhere in the path.
  if (path.includes('..')) return 'segment';
  for (const seg of path.split('/')) {
    if (!seg) return 'segment';
    if (RESERVED_RE.test(seg)) return 'reserved';
    if (TRAILING_RE.test(seg)) return 'trailing';
  }
  return null;
}

/** The `harness.command.create.errors.*` message of each reason. */
export const COMMAND_PATH_ERROR_KEY: Record<CommandPathError, string> = {
  required: 'fileNameRequired',
  reserved: 'reservedChars',
  trailing: 'trailingSpace',
  segment: 'invalidSegment',
};

/**
 * A file path without its `.md` — the extension is added once, by the caller. Any case
 * is taken off, as the server does when it derives the slash name, so `abc.MD` becomes
 * `abc.md` (`/abc`) rather than `abc.MD.md` (RU-11.1.1 v2 #30).
 */
export function stripMdExtension(path: string): string {
  return path.replace(/\.md$/i, '');
}
