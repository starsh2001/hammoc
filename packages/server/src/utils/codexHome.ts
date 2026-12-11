import os from 'node:os';
import path from 'node:path';

/** The Codex CLI's own home — CODEX_HOME when set (every CLI Hammoc spawns inherits it),
 *  else ~/.codex. Resolved per call, so every file Hammoc reads under it follows the same
 *  home the running conversations use (RU-08 v2 #3). Dependency-free so modules that must
 *  not pull the Codex CLI service in (the session service, the backup plan) can share it
 *  (RU-09.1.2 v2 #54). */
export function codexHomeDir(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}
