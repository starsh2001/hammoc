/**
 * The slash name a command file is invoked under — one rule for the chat
 * palette's disk scan and the harness workbench's command cards, so the two
 * never name the same file differently (RU-10.1.1 v2 verify20 신규-A).
 *
 * The path under the commands root becomes colon-joined segments
 * (`A/B/foo.md` → `/A:B:foo`). A plugin's commands carry the plugin name in
 * front, as the engine invokes them (`<plugin>@<marketplace>` catalog key →
 * `/<plugin>:foo`) — without it a plugin `deploy.md` would read as a project
 * `/deploy` or as another plugin's command of the same file name.
 */
export function commandSlashName(relPathPosix: string, pluginKey?: string): string {
  const segments = relPathPosix.replace(/\.md$/i, '').split('/');
  const namespace = pluginKey !== undefined ? pluginNamespace(pluginKey) : undefined;
  return `/${(namespace !== undefined ? [namespace, ...segments] : segments).join(':')}`;
}

/** The plugin part of an installed-plugins catalog key `<plugin>@<marketplace>`. */
export function pluginNamespace(pluginKey: string): string {
  const at = pluginKey.lastIndexOf('@');
  return at > 0 ? pluginKey.slice(0, at) : pluginKey;
}
