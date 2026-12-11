/**
 * Story 61.10: the one `.gitignore` pattern the harness workbench adds to a project — the
 * screen's "move the secret to a local file" flow (Story 30.7) appends it when missing, and
 * the `hammoc_harness_gitignore_local_pattern` MCP tool appends the same value (never another).
 */

/** The pattern a project's `.gitignore` must contain so a `.claude/**` sibling `*.local.*` file is local. */
export const HARNESS_REQUIRED_LOCAL_PATTERN = '**/.claude/**/*.local.*';
