/**
 * Where the live Claude Code OAuth credential is (RU-06.1 v2 #5).
 *
 * The CLI keeps that credential in one of two backends (sdk-upstream-issues §27): the
 * plaintext `<config dir>/.credentials.json` (`<config dir>` = CLAUDE_CONFIG_DIR, else
 * `~/.claude` — RU-09.1.2 v2 #55), or — on macOS — a login-keychain generic password.
 * A Mac user who logged in through Claude Code therefore may have NO credential file at all,
 * and every reader that only looked for the file reported "not logged in": chat sends were
 * refused, an in-app login never completed, switching/probing had nothing to read.
 *
 * Every reader of the live credential goes through this module instead of the file:
 *
 *   - the file first, exactly as before (it is the only store on Windows/Linux, and wins when
 *     both exist);
 *   - the keychain only when the file is ABSENT and the platform is darwin.
 *
 * The keychain item, from static extraction of the bundled CLI (SDK 0.3.310, re-read 0.3.322):
 * service `Claude Code-credentials`, with a `-<8 hex>` suffix when CLAUDE_CONFIG_DIR is set (see
 * {@link claudeKeychainService}), account `claude-code-user` (older CLIs
 * used the OS user name, so reads do not pin the account), value = the same JSON document the
 * file holds. The CLI writes it with `security -i` + `add-generic-password -U … -X <hex>` so the
 * secret stays off the command line, falling back to plain arguments only for a command too long
 * for `security -i`'s line; writes here do the same.
 *
 * Fail-safe by construction (owner decision 2026-10-27): any keychain failure — no `security`
 * binary, a locked keychain, a timeout, a value that is not a credential document — reads as
 * "no keychain credential", which is precisely the file-only behaviour this replaced. NOT
 * verified on a real Mac; the evidence is the upstream record and the binary extraction.
 */

import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { claudeConfigDir } from './claudeConfigDir.js';

/** The keychain service the CLI stores its OAuth credential under for the default config folder. */
export const CLAUDE_KEYCHAIN_SERVICE = 'Claude Code-credentials';

/**
 * The keychain service the running engine uses — the bundled CLI's rule (SDK 0.3.322): when
 * `CLAUDE_SECURESTORAGE_CONFIG_DIR` is present it decides (a suffix unless it is empty, hashed
 * from it); otherwise a suffix only when CLAUDE_CONFIG_DIR is set, hashed from the config
 * folder. The suffix is `-` + the first 8 hex digits of sha256 of the NFC-normalized folder
 * (RU-09.1.2 v2 #55). Not verified on a real Mac — the evidence is the binary extraction.
 */
export function claudeKeychainService(): string {
  const secure = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  const plain = secure !== undefined ? !secure : !process.env.CLAUDE_CONFIG_DIR;
  if (plain) return CLAUDE_KEYCHAIN_SERVICE;
  const folder = (secure !== undefined ? secure : claudeConfigDir()).normalize('NFC');
  return `${CLAUDE_KEYCHAIN_SERVICE}-${createHash('sha256').update(folder).digest('hex').substring(0, 8)}`;
}
/** The account name the current CLI writes (older ones used the OS user name). */
export const CLAUDE_KEYCHAIN_ACCOUNT = 'claude-code-user';

/** `security` exits with this when no item matches. */
const SECURITY_ITEM_NOT_FOUND = 44;
const SECURITY_TIMEOUT_MS = 3_000;
/** The longest command (newline included) the CLI sends through `security -i`'s stdin. */
const SECURITY_STDIN_LINE_LIMIT = 4032;
/**
 * How long one keychain read is reused. Availability is checked on every chat send and the
 * usage/identity caches stamp on every read — a `security` spawn each time would be wasteful.
 * Every write/delete through this module drops it, so only an EXTERNAL change can be this late.
 */
const KEYCHAIN_CACHE_MS = 2_000;

export type ClaudeCredentialSource = 'file' | 'keychain';

export interface LiveClaudeCredential {
  /** The credential document's JSON text, as stored. */
  text: string;
  source: ClaudeCredentialSource;
}

let keychainCache: { at: number; text: string | null } | null = null;

/** TEST DETERMINISM ONLY — the keychain read cache is process-global. */
export function resetClaudeCredentialStoreCache(): void {
  keychainCache = null;
}

/** `<config dir>/.credentials.json`, resolved at call time (tests redirect the home directory). */
export function claudeCredentialsPath(): string {
  return path.join(claudeConfigDir(), '.credentials.json');
}

function keychainSupported(): boolean {
  return process.platform === 'darwin';
}

/**
 * `security -w` prints a printable value as text and anything else as hex — a value stored
 * with a newline in it comes back hex-encoded. Accept both; anything that is not a credential
 * document (an object with a non-empty `claudeAiOauth.accessToken`) is "no credential".
 */
function parseKeychainValue(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const candidates = [trimmed];
  if (/^(?:[0-9a-fA-F]{2})+$/.test(trimmed)) {
    candidates.push(Buffer.from(trimmed, 'hex').toString('utf-8'));
  }
  for (const text of candidates) {
    try {
      const token = (JSON.parse(text) as { claudeAiOauth?: { accessToken?: unknown } })?.claudeAiOauth?.accessToken;
      if (typeof token === 'string' && token.length > 0) return text;
    } catch {
      /* try the next decoding */
    }
  }
  return null;
}

function readKeychain(fresh: boolean): string | null {
  if (!keychainSupported()) return null;
  const now = Date.now();
  if (!fresh && keychainCache && now - keychainCache.at < KEYCHAIN_CACHE_MS) return keychainCache.text;
  let text: string | null = null;
  try {
    const result = spawnSync('security', ['find-generic-password', '-s', claudeKeychainService(), '-w'], {
      encoding: 'utf-8',
      timeout: SECURITY_TIMEOUT_MS,
      windowsHide: true,
    });
    if (!result.error && result.status === 0 && typeof result.stdout === 'string') {
      text = parseKeychainValue(result.stdout);
    }
  } catch {
    text = null;
  }
  keychainCache = { at: now, text };
  return text;
}

/**
 * The live credential document and where it came from, or null when there is none.
 * `fresh` skips the short keychain read cache — for a caller waiting on a change.
 */
export function readLiveClaudeCredential(options: { fresh?: boolean } = {}): LiveClaudeCredential | null {
  try {
    return { text: fs.readFileSync(claudeCredentialsPath(), 'utf-8'), source: 'file' };
  } catch (err) {
    // Only an ABSENT file hands over to the keychain. A file that exists but cannot be read is
    // still the file's verdict — the keychain is not consulted behind its back.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return null;
  }
  const text = readKeychain(options.fresh === true);
  return text === null ? null : { text, source: 'keychain' };
}

/** The live OAuth access token, or null when there is none or the document has none. */
export function readLiveClaudeAccessToken(options: { fresh?: boolean } = {}): string | null {
  const live = readLiveClaudeCredential(options);
  if (!live) return null;
  try {
    const token = (JSON.parse(live.text) as { claudeAiOauth?: { accessToken?: unknown } })?.claudeAiOauth?.accessToken;
    return typeof token === 'string' && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/**
 * Whether a credential exists — the file's mere presence (unchanged rule), else a keychain item
 * that holds a credential document.
 */
export function hasLiveClaudeCredential(): boolean {
  if (fs.existsSync(claudeCredentialsPath())) return true;
  return readKeychain(false) !== null;
}

/**
 * A value that changes whenever the live credential changes ('missing' when there is none).
 * The file keeps its old size+mtime stamp; a keychain credential, which has no mtime, is
 * stamped by a hash of its content.
 */
export function liveClaudeCredentialStamp(): string {
  try {
    const stat = fs.statSync(claudeCredentialsPath());
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    /* absent — fall through to the keychain */
  }
  const text = readKeychain(false);
  if (text === null) return 'missing';
  return `keychain:${createHash('sha256').update(text).digest('hex').slice(0, 16)}`;
}

/**
 * Replace the keychain credential (`-U` updates the item in place). Returns whether `security`
 * reported success.
 *
 * The value travels on `security -i`'s stdin, off the command line — but only while the command
 * fits the line `security -i` reads at once. A credential document that also carries MCP OAuth
 * tokens can outgrow it, so a longer command runs as plain arguments instead, exactly as the CLI
 * splits its own keychain writes (RU-06.1 v2 verify5 new-1: `s.length <= 4032`, newline counted).
 */
export function writeKeychainCredential(text: string): boolean {
  if (!keychainSupported()) return false;
  keychainCache = null;
  const hex = Buffer.from(text, 'utf-8').toString('hex');
  const service = claudeKeychainService();
  const command = `add-generic-password -U -a "${CLAUDE_KEYCHAIN_ACCOUNT}" -s "${service}" -X "${hex}"\n`;
  try {
    const result = command.length <= SECURITY_STDIN_LINE_LIMIT
      ? spawnSync('security', ['-i'], {
          input: command,
          encoding: 'utf-8',
          timeout: SECURITY_TIMEOUT_MS,
          windowsHide: true,
        })
      : spawnSync(
          'security',
          ['add-generic-password', '-U', '-a', CLAUDE_KEYCHAIN_ACCOUNT, '-s', service, '-X', hex],
          { encoding: 'utf-8', timeout: SECURITY_TIMEOUT_MS, windowsHide: true },
        );
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

/**
 * Remove every keychain credential item (logout). Older CLIs filed it under another account
 * name, so this deletes until none is left (bounded). Returns true when none remains — judged by
 * the same read every other check uses, so a `security` that cannot run at all (which reads as
 * "no keychain credential") does not turn a logout into a failure. Always true off macOS.
 */
export function deleteKeychainCredential(): boolean {
  if (!keychainSupported()) return true;
  keychainCache = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const result = spawnSync('security', ['delete-generic-password', '-s', claudeKeychainService()], {
        encoding: 'utf-8',
        timeout: SECURITY_TIMEOUT_MS,
        windowsHide: true,
      });
      if (result.status === SECURITY_ITEM_NOT_FOUND) return true;
      if (result.error || result.status !== 0) break;
    } catch {
      break;
    }
  }
  return readKeychain(true) === null;
}
