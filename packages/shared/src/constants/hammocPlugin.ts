/**
 * Story 40.6: identity constants for the Hammoc-shipped plugin bundle.
 *
 * The engine's plugin loader (probe-measured 2026-07-15) ONLY loads catalog
 * entries whose key is `name@marketplace` AND whose marketplace exists in
 * known_marketplaces.json with a marketplace.json listing the plugin — a bare
 * `hammoc` key is silently ignored. Hammoc therefore self-hosts a synthetic
 * `hammoc` marketplace, making the canonical catalog/enabledPlugins key
 * `hammoc@hammoc` while skills stay namespaced by plugin NAME (`hammoc:<skill>`).
 */

/** Plugin (bundle) name — also the MCP server name and the skill namespace prefix. */
export const HAMMOC_PLUGIN_NAME = 'hammoc';

/** Synthetic self-hosted marketplace name. */
export const HAMMOC_MARKETPLACE_NAME = 'hammoc';

/** Catalog / enabledPlugins key (`<plugin>@<marketplace>`). */
export const HAMMOC_PLUGIN_KEY = `${HAMMOC_PLUGIN_NAME}@${HAMMOC_MARKETPLACE_NAME}`;

/** Engine-facing qualified skill name for a bundled skill. */
export function hammocQualifiedSkillName(skillName: string): string {
  return `${HAMMOC_PLUGIN_NAME}:${skillName}`;
}
