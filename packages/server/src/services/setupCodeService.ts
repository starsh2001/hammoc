/**
 * First-run setup code.
 *
 * Until a password exists, whoever reaches the server first could choose it —
 * and on a fresh install reachable over a LAN, a tunnel or a cloud VM, that
 * need not be the owner. So choosing the first password also requires a
 * one-time code that only someone who can see the server's console or log
 * file can know. No network property can stand in for it: behind a reverse
 * proxy or tunnel on the same machine, every visitor looks local.
 *
 * The code lives in memory only; each process start without a password makes a
 * new one, and a successful setup consumes it. HAMMOC_SETUP_CODE pins the
 * value for unattended installs (containers, test harnesses).
 */

import crypto from 'node:crypto';
import { createLogger } from '../utils/logger.js';

const log = createLogger('setup');

/** No 0/O, 1/I/L — the code is often read off one screen and typed on another. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;

let setupCode: string | null = null;
/**
 * A setup request passed the code check and has not finished yet. The code is
 * then reserved — neither unused nor spent — until {@link finishSetup} settles
 * it: a second request is refused, and the code stays in place so nothing
 * re-issues one meanwhile. Spending it at the check instead let the status
 * endpoint (which re-arms a missing code for the "config.json deleted to start
 * over" path) bring a pinned HAMMOC_SETUP_CODE straight back, and a second setup
 * got through while the first was still hashing.
 */
let setupInFlight = false;

/** Uppercase and drop separators/spaces, so `abcd efgh` matches `ABCD-EFGH`. */
export function normalizeSetupCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function generateSetupCode(): string {
  let raw = '';
  for (let i = 0; i < CODE_LENGTH; i++) raw += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/**
 * The current setup code, created on first use. `pinned` tells whether it came
 * from HAMMOC_SETUP_CODE (the operator already knows it — do not echo it).
 * A newly made code is written to the log unless `quiet` — server startup
 * prints its own banner with the setup URL instead.
 */
export function ensureSetupCode(options: { quiet?: boolean } = {}): { code: string; pinned: boolean } {
  const pinnedValue = process.env.HAMMOC_SETUP_CODE?.trim();
  if (setupCode === null) {
    setupCode = pinnedValue || generateSetupCode();
    if (!pinnedValue && !options.quiet) {
      log.info(`First-time setup code: ${setupCode}`);
    }
  }
  return { code: setupCode, pinned: !!pinnedValue && setupCode === pinnedValue };
}

/**
 * Check a submitted code and, when it matches, reserve it for this request —
 * atomically, before any async work, so two parallel setup requests cannot both
 * get through. The caller must settle the reservation with {@link finishSetup}.
 */
export function consumeSetupCode(input: unknown): boolean {
  if (setupCode === null || setupInFlight || typeof input !== 'string') return false;
  const given = Buffer.from(normalizeSetupCode(input));
  const expected = Buffer.from(normalizeSetupCode(setupCode));
  if (given.length === 0 || given.length !== expected.length) return false;
  if (!crypto.timingSafeEqual(given, expected)) return false;
  setupInFlight = true;
  return true;
}

/**
 * Settle the reservation {@link consumeSetupCode} made. A saved password spends
 * the code; a failed save releases it, so setup can be retried with the same
 * code without restarting the server.
 */
export function finishSetup(succeeded: boolean): void {
  setupInFlight = false;
  if (succeeded) setupCode = null;
}

/** Test seam: forget the current code. */
export function resetSetupCodeForTests(): void {
  setupCode = null;
  setupInFlight = false;
}
