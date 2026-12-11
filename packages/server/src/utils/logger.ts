/**
 * Server Logger — level-filtered logging with console + file output
 *
 * Usage:
 *   import { createLogger } from '../utils/logger.js';
 *   const log = createLogger('sessionService');
 *   log.info('START: items=5');
 *   log.debug('executeLoop: ENTER');
 *   log.error('UNEXPECTED:', err.message);
 *
 * Configuration:
 *   LOG_LEVEL env var: ERROR | WARN | INFO | DEBUG | VERBOSE (default: DEBUG in dev, INFO in prod)
 */

import { appendFileSync, mkdirSync } from 'fs';
import path from 'path';
import { LogLevel, parseLogLevel } from '@hammoc/shared';

// Determine the default log level from environment
// Reads process.env directly (not from config/index.ts) to avoid circular dependency
const envLevel = parseLogLevel(process.env.LOG_LEVEL);
const isProduction = process.env.NODE_ENV === 'production';
// The level without a stored preference: LOG_LEVEL, else INFO in production / DEBUG in dev.
const defaultLevel: LogLevel = envLevel ?? (isProduction ? LogLevel.INFO : LogLevel.DEBUG);
// `let` (not `const`) so the debug settings panel can change the active level at runtime
// via applyLogLevelPreference() — see Story BS-6. Starts at the default; the boot then applies
// the stored preference (config is intentionally NOT imported here to avoid a circular dependency).
let currentLevel: LogLevel = defaultLevel;

/**
 * Story 47.5 (AC4): file output is SUPPRESSED under a test run.
 *
 * Why it matters: the dev server and vitest both run with cwd = packages/server, so a test run
 * appended to the very same logs/server-<date>.log the running server writes — one full suite added
 * ~600 lines (~26% of that day's file), and the crash-fallback warnings it emitted were later
 * counted as production incidents. Forensics read that file as a record of what the server did.
 *
 * Why VITEST and not NODE_ENV: measured in this repo, a vitest worker has VITEST='true' but
 * NODE_ENV='production' (vitest does not overwrite an already-set NODE_ENV, and this machine sets it
 * globally). Forcing NODE_ENV='test' via the server's vitest config would flip EVERY prod branch in
 * the server — including this logger's own default level — which is far more blast radius than AC4
 * is worth.
 *
 * Why suppress and not redirect to logs/test/: a separate file only works if whoever reads the logs
 * knows to ignore it, and that assumption is exactly what failed here. Suppression makes the
 * production log honest by construction. Console output stays untouched, so the vitest reporter
 * still shows everything and console-asserting tests are unaffected.
 */
const isTestRun = !!process.env.VITEST;

// Logs directory, created LAZILY by the first file write (inside its try): nearly every server
// module imports this one, so creating it at module load turned an unwritable cwd (Task
// Scheduler's System32, systemd without WorkingDirectory, a read-only mount) into a boot crash —
// where losing the file log and keeping the console is the right outcome.
const logsDir = path.join(process.cwd(), 'logs');
let logsDirReady = false;

function getLogFile(): string {
  if (!logsDirReady) {
    mkdirSync(logsDir, { recursive: true });
    logsDirReady = true;
  }
  const date = new Date().toISOString().split('T')[0];
  return path.join(logsDir, `server-${date}.log`);
}

// JSON.stringify writes an Error as `{}`, which once hid a load failure's cause
// for hours — an Error goes in as its stack (name and message on the first line).
function formatArgForFile(a: unknown): string {
  if (typeof a === 'string') return a;
  if (a instanceof Error) return a.stack ?? `${a.name}: ${a.message}`;
  return JSON.stringify(a);
}

function formatForFile(levelName: string, module: string, message: string, args: unknown[]): string {
  const ts = new Date().toISOString();
  const argsStr = args.length > 0
    ? ' ' + args.map(formatArgForFile).join(' ')
    : '';
  return `[${ts}] [${levelName}] [${module}] ${message}${argsStr}\n`;
}

const consoleMethods: Record<number, (...args: unknown[]) => void> = {
  [LogLevel.ERROR]: console.error,
  [LogLevel.WARN]: console.warn,
  [LogLevel.INFO]: console.log,
  [LogLevel.DEBUG]: console.log,
  [LogLevel.VERBOSE]: console.log,
};

const levelNames: Record<number, string> = {
  [LogLevel.ERROR]: 'ERROR',
  [LogLevel.WARN]: 'WARN',
  [LogLevel.INFO]: 'INFO',
  [LogLevel.DEBUG]: 'DEBUG',
  [LogLevel.VERBOSE]: 'VERBOSE',
};

function writeLog(level: LogLevel, module: string, message: string, ...args: unknown[]): void {
  if (level > currentLevel) return;

  // Console output
  const prefix = `[${module}]`;
  if (args.length > 0) {
    consoleMethods[level](`${prefix} ${message}`, ...args);
  } else {
    consoleMethods[level](`${prefix} ${message}`);
  }

  // File output (suppressed under a test run — see isTestRun above)
  if (isTestRun) return;
  try {
    appendFileSync(getLogFile(), formatForFile(levelNames[level], module, message, args), 'utf-8');
  } catch {
    // Silent — logging should never crash the app
  }
}

export interface Logger {
  error(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  debug(message: string, ...args: unknown[]): void;
  verbose(message: string, ...args: unknown[]): void;
}

/**
 * Create a module-scoped logger instance.
 */
export function createLogger(module: string): Logger {
  return {
    error: (message: string, ...args: unknown[]) => writeLog(LogLevel.ERROR, module, message, ...args),
    warn: (message: string, ...args: unknown[]) => writeLog(LogLevel.WARN, module, message, ...args),
    info: (message: string, ...args: unknown[]) => writeLog(LogLevel.INFO, module, message, ...args),
    debug: (message: string, ...args: unknown[]) => writeLog(LogLevel.DEBUG, module, message, ...args),
    verbose: (message: string, ...args: unknown[]) => writeLog(LogLevel.VERBOSE, module, message, ...args),
  };
}

/** Get current effective log level (for display/diagnostics) */
export function getEffectiveLogLevel(): LogLevel {
  return currentLevel;
}

/** The level without a stored preference (LOG_LEVEL, else the mode default) — what the debug panel shows when unset. */
export function getDefaultLogLevel(): LogLevel {
  return defaultLevel;
}

/**
 * Change the active log level at runtime.
 * Takes effect immediately for all loggers (they share this module-level `currentLevel`),
 * with no server restart. Does not persist.
 */
export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

/**
 * Apply the stored server log level preference (`debugServerLogLevel`, Story BS-6 debug panel).
 * The preference is authoritative once set — LOG_LEVEL / the mode default is the level without
 * one, as the panel shows it — so the preferences save and the boot both call this:
 * a level name sets it, null (the key cleared) returns to the default, and any other value (not
 * a level, e.g. an old file's junk) leaves the level as it is. Never throws — it runs after the
 * save already happened, and on boot with whatever the file holds.
 */
export function applyLogLevelPreference(value: unknown): void {
  if (value === null) {
    currentLevel = defaultLevel;
    return;
  }
  const level = typeof value === 'string' ? parseLogLevel(value) : undefined;
  if (level !== undefined) currentLevel = level;
}
