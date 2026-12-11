/**
 * A project's folder name — the last path segment, as the project list cards show it.
 * The screens and the server's notices name a project by it (RU-05.1 v2 #14), so both
 * read this one rule.
 */
export function projectFolderName(originalPath: string): string {
  return originalPath.split(/[/\\]/).filter(Boolean).pop() || originalPath;
}
