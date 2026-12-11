// The default object, not the namespace: suites redirect the home directory by spying on it.
import os from 'node:os';
import path from 'node:path';

/**
 * Claude Code's own config folder — CLAUDE_CONFIG_DIR when set (every engine Hammoc spawns
 * inherits the server's environment), else ~/.claude. Conversation records (`projects/`),
 * the credential file, user-scope settings · skills · commands · plugins all live here, so
 * every file Hammoc reads or writes under it must follow the same folder the engine uses
 * (RU-09.1.2 v2 #55 — the bundled engine resolves `CLAUDE_CONFIG_DIR ?? <home>/.claude`,
 * SDK 0.3.322). Resolved per call; dependency-free, like `codexHomeDir()`.
 */
export function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

/**
 * The engine's global config file `.claude.json` (identity cache `oauthAccount`, user- and
 * local-scope MCP servers). It sits in the HOME, beside `~/.claude` — but inside
 * CLAUDE_CONFIG_DIR when that is set (the bundled engine: `join(CLAUDE_CONFIG_DIR || homedir(),
 * '.claude.json')`, SDK 0.3.322).
 */
export function claudeGlobalConfigPath(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json');
}
