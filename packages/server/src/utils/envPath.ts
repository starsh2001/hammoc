/**
 * Environment PATH normalization (Story BS-12 / ISSUE-109)
 *
 * A server started from Git Bash (MSYS) inherits a PATH whose entries are in
 * POSIX drive form (`/c/Program Files/nodejs`). Children spawned through
 * cmd.exe (SDK CLI → plugin MCP `npx` spawns, SessionStart hooks, PTY, git)
 * cannot resolve executables through those entries, so plugin MCP
 * connectivity silently depended on *how the server was started*.
 * Normalizing once at boot — before any child process is spawned — gives
 * every child a healthy Windows-form PATH regardless of the launching shell.
 *
 * Conservative by design: only entries matching the POSIX drive pattern are
 * converted; everything else (including MSYS-internal paths like /usr/bin)
 * is preserved verbatim and in order. A healthy PATH is a complete no-op.
 */

import path from 'path';
import { createLogger } from './logger.js';

const log = createLogger('envPath');

/** Matches a POSIX drive-form entry: `/c/...` or a bare drive root `/c`. */
const POSIX_DRIVE_RE = /^\/([a-zA-Z])(\/|$)/;

export interface NormalizeWindowsPathOptions {
  /** Directory holding node.exe / npx / npm.cmd — path.dirname(process.execPath). */
  nodeDir: string;
  /** npm global shim directory (%APPDATA%\npm). Omit when APPDATA is undefined. */
  appDataNpmDir?: string;
}

export interface NormalizeWindowsPathResult {
  /** The normalized PATH string. Equals the input when `changed` is false. */
  path: string;
  /** Number of POSIX drive-form entries converted to Windows form. */
  converted: number;
  /** Directories prepended, in final leading order. */
  prepended: string[];
  /** Number of duplicate entries removed. */
  deduped: number;
  /** Whether the output differs from the input. */
  changed: boolean;
}

/**
 * Comparison key shared by dedup and presence checks: case-insensitive,
 * ignoring trailing backslashes (AC 4).
 */
function entryKey(entry: string): string {
  return entry.replace(/\\+$/, '').toLowerCase();
}

/** Convert one POSIX drive-form entry to Windows form; null when not drive-form. */
function convertEntry(entry: string): string | null {
  const m = POSIX_DRIVE_RE.exec(entry);
  if (!m) return null;
  const drive = m[1].toUpperCase();
  if (m[2] === '') return `${drive}:`; // bare drive root: `/c` → `C:`
  const rest = entry.slice(m[0].length);
  return `${drive}:\\${rest.replace(/\//g, '\\')}`;
}

/**
 * Pure PATH-string transform (win32 semantics, `;` separator):
 * POSIX drive-form entries are converted to Windows form, duplicates are
 * removed (first-seen original form wins), and `nodeDir` / `appDataNpmDir`
 * are prepended when absent so the final leading order is
 * nodeDir → appDataNpmDir. Does not read process.env — fully testable.
 */
export function normalizeWindowsPath(
  rawPath: string | undefined,
  options: NormalizeWindowsPathOptions,
): NormalizeWindowsPathResult {
  const original = rawPath ?? '';
  const sourceEntries = original === '' ? [] : original.split(';');

  let converted = 0;
  const convertedEntries = sourceEntries.map((entry) => {
    const win = convertEntry(entry);
    if (win === null) return entry;
    converted++;
    return win;
  });

  // Deduplicate, keeping the first-seen original form. Empty entries (e.g. a
  // trailing `;`) are preserved verbatim, never treated as duplicates.
  const seen = new Set<string>();
  let deduped = 0;
  const uniqueEntries: string[] = [];
  for (const entry of convertedEntries) {
    if (entry === '') {
      uniqueEntries.push(entry);
      continue;
    }
    const key = entryKey(entry);
    if (seen.has(key)) {
      deduped++;
      continue;
    }
    seen.add(key);
    uniqueEntries.push(entry);
  }

  // Prepend missing well-known directories. Push order here IS the final
  // leading order: nodeDir first, then the npm global shim dir (AC 1, 2).
  const toPrepend: string[] = [];
  if (options.nodeDir && !seen.has(entryKey(options.nodeDir))) {
    toPrepend.push(options.nodeDir);
    seen.add(entryKey(options.nodeDir));
  }
  if (options.appDataNpmDir && !seen.has(entryKey(options.appDataNpmDir))) {
    toPrepend.push(options.appDataNpmDir);
    seen.add(entryKey(options.appDataNpmDir));
  }

  const finalPath = [...toPrepend, ...uniqueEntries].join(';');

  return {
    path: finalPath,
    converted,
    prepended: toPrepend,
    deduped,
    changed: finalPath !== original,
  };
}

/**
 * Normalize process.env.PATH in place at boot (win32 only). Must run before
 * any child process is spawned so SDK CLI / MCP / hook / PTY / git children
 * inherit a healthy PATH. No-op on other platforms and on healthy PATHs.
 */
export function applyEnvPathNormalization(): void {
  if (process.platform !== 'win32') return;

  const appData = process.env.APPDATA;
  const result = normalizeWindowsPath(process.env.PATH, {
    nodeDir: path.dirname(process.execPath),
    appDataNpmDir: appData ? path.join(appData, 'npm') : undefined,
  });

  if (!result.changed) return;

  process.env.PATH = result.path;
  log.info(
    `Normalized inherited PATH for child spawns: ${result.converted} POSIX-form entries converted, ` +
      `${result.deduped} duplicates removed, prepended [${result.prepended.join(', ')}]`,
  );
}
