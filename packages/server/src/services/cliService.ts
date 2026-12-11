import { execSync, exec } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import { CLIStatusResponse, DEFAULT_SETUP_COMMANDS, isClaudeAvailable } from '@hammoc/shared';
import { fileKeyedProbe } from '../utils/fileKeyedProbe.js';
import { hasLiveClaudeCredential, readLiveClaudeCredential } from '../utils/claudeCredentialStore.js';

const execAsync = promisify(exec);

// Timeout setting (5 seconds)
const CLI_TIMEOUT = 5000;

// Resolve a known-good shell on Windows (full path, works from any parent shell)
function getWin32Shell(): string {
  if (process.env.COMSPEC) return process.env.COMSPEC;
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  return path.join(systemRoot, 'System32', 'cmd.exe');
}

/**
 * Resolve the absolute path of the `claude` executable once at startup.
 * Caches the result so subsequent checks don't depend on PATH at all.
 *
 * A MISS is only trusted for {@link MISS_RETRY_MS}: kept for the life of the
 * process, a CLI installed while the server was running stayed "not installed"
 * until a restart. The lookup spawns a shell, so the status endpoint (hit on
 * every screen change and window focus) still does not re-run it on every hit.
 */
let resolvedClaudePath: string | null = null;
/** When the last lookup came back empty (0 = never). */
let lastMissAt = 0;
const MISS_RETRY_MS = 30_000;

function resolveClaudePath(): string | null {
  if (resolvedClaudePath !== null) return resolvedClaudePath;
  if (lastMissAt !== 0 && Date.now() - lastMissAt < MISS_RETRY_MS) return null;

  const isWin = process.platform === 'win32';

  // 1) Try `where` (Windows) / `which` (Unix) via a known-good shell
  try {
    const cmd = isWin ? 'where claude' : 'which claude';
    const shell = isWin ? getWin32Shell() : undefined;
    const result = execSync(cmd, { timeout: CLI_TIMEOUT, ...(shell && { shell }), encoding: 'utf-8' });
    const firstLine = result.trim().split(/\r?\n/)[0];
    if (firstLine && fs.existsSync(firstLine)) {
      resolvedClaudePath = firstLine;
      console.log('[cliService] Resolved claude path:', resolvedClaudePath);
      return resolvedClaudePath;
    }
  } catch { /* not in PATH */ }

  // 2) Check common npm global locations
  const candidates: string[] = [];
  if (isWin) {
    const appData = process.env.APPDATA;
    if (appData) candidates.push(path.join(appData, 'npm', 'claude.cmd'));
    // npm prefix based on current node location
    const nodeDir = path.dirname(process.execPath);
    candidates.push(path.join(nodeDir, 'claude.cmd'));
  } else {
    candidates.push('/usr/local/bin/claude', '/usr/bin/claude');
    // npm global bin from node location
    const nodeDir = path.dirname(process.execPath);
    candidates.push(path.join(nodeDir, 'claude'));
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      resolvedClaudePath = candidate;
      console.log('[cliService] Resolved claude path (candidate):', resolvedClaudePath);
      return resolvedClaudePath;
    }
  }

  if (lastMissAt === 0) console.warn('[cliService] Could not resolve claude executable path');
  lastMissAt = Date.now(); // not found — looked up again once MISS_RETRY_MS has passed
  return null;
}

/**
 * Service for checking Claude CLI installation and authentication status
 */
export class CliService {
  /**
   * Check if Claude CLI is installed
   * @returns true if CLI is installed, false otherwise
   */
  async checkCliInstalled(): Promise<boolean> {
    if (!resolveClaudePath()) return false;
    return (await this.versionProbe()) ?? false;
  }

  /**
   * `claude --version`, reused while the binary is unchanged (fileKeyedProbe). The
   * status endpoint is hit on every screen change and window focus by every mounted
   * consumer; a process start per hit bought nothing while the binary stayed the
   * same. A failed run is not kept — a timeout under load says nothing about the file.
   */
  private readonly versionProbe = fileKeyedProbe(
    () => [resolveClaudePath() ?? ''],
    async () => {
      const claudePath = resolveClaudePath();
      if (!claudePath) return undefined;
      try {
        const shell = process.platform === 'win32' ? getWin32Shell() : undefined;
        await execAsync(`"${claudePath}" --version`, { timeout: CLI_TIMEOUT, ...(shell && { shell }) });
        return true;
      } catch {
        return undefined;
      }
    },
  );

  /**
   * Check if user is authenticated with Claude
   * Uses the live credential store: the credentials file, or on macOS the login keychain when
   * the file is absent (RU-06.1 v2 #5 — a Claude Code login there keeps no file)
   * @returns true if credentials exist, false otherwise
   */
  async checkAuthentication(): Promise<boolean> {
    try {
      return hasLiveClaudeCredential();
    } catch {
      return false;
    }
  }

  /**
   * Check if ANTHROPIC_API_KEY environment variable is set
   * @returns true if API key is set, false otherwise
   */
  async checkApiKey(): Promise<boolean> {
    return !!process.env.ANTHROPIC_API_KEY;
  }

  /**
   * Lightweight Claude availability read (Story 44.4) — the shared
   * `isClaudeAvailable` predicate composed from the two existence checks
   * (credentials file stat + env read, microseconds). Consumed by the
   * chat:send pre-block on EVERY send, uncached, so it must NEVER touch
   * `checkCliInstalled` (a version exec with a 5s timeout) — the normal
   * authenticated send path pays no extra latency (AC6) and a logout is
   * detected on the very next send (AC4).
   */
  async checkAvailability(): Promise<boolean> {
    return isClaudeAvailable({
      authenticated: await this.checkAuthentication(),
      apiKeySet: await this.checkApiKey(),
    });
  }

  /**
   * The two deadlines the stored OAuth credential records, each null when absent (an API-key
   * setup, or a credential written before the field existed). Read together from one file read
   * because they are only meaningful as a pair.
   *
   * `sessionExpiresAt` is the deadline of the refresh token, which no renewal can cross: past it
   * the next renewal is rejected. `accessTokenExpiresAt` is when the token currently in hand runs
   * out — the moment that rejection actually happens and kills the running turn. Between the two
   * the session is already unrenewable yet still perfectly usable, which is exactly the window a
   * user reads as "it says expired but it works fine".
   *
   * Read here rather than through the account store, matching how every other consumer of this
   * file (usage probe, token counter, login service) reads it — a plain read, no shared state.
   */
  async readCredentialDeadlines(): Promise<{
    sessionExpiresAt: number | null;
    accessTokenExpiresAt: number | null;
  }> {
    const positive = (value: unknown): number | null =>
      typeof value === 'number' && value > 0 ? value : null;
    try {
      const live = readLiveClaudeCredential();
      if (!live) return { sessionExpiresAt: null, accessTokenExpiresAt: null };
      const oauth = (JSON.parse(live.text) as {
        claudeAiOauth?: { refreshTokenExpiresAt?: number; expiresAt?: number };
      }).claudeAiOauth;
      return {
        sessionExpiresAt: positive(oauth?.refreshTokenExpiresAt),
        accessTokenExpiresAt: positive(oauth?.expiresAt),
      };
    } catch {
      return { sessionExpiresAt: null, accessTokenExpiresAt: null };
    }
  }

  /**
   * Get complete CLI status including installation, authentication, and API key status
   * @returns CLIStatusResponse with all status fields
   */
  async getStatus(): Promise<CLIStatusResponse> {
    const response: CLIStatusResponse = {
      cliInstalled: false,
      authenticated: false,
      apiKeySet: false,
      setupCommands: { ...DEFAULT_SETUP_COMMANDS },
    };

    try {
      response.cliInstalled = await this.checkCliInstalled();

      // Always check authentication (filesystem check) independently of CLI PATH status.
      // CLI may not be in PATH but credentials can still exist.
      response.authenticated = await this.checkAuthentication();

      // API key can be checked regardless of CLI installation
      response.apiKeySet = await this.checkApiKey();

      // Absolute deadline of the OAuth session, so a re-login can be prompted BEFORE it is hit,
      // plus the access token's own expiry, which is how much grace is left once that deadline
      // has already passed. Deliberately part of the status poll rather than a separate channel:
      // this is the same "is Claude usable" question, one axis deeper than existence — a
      // credential that exists but whose refresh chain expires tonight will fail mid-conversation.
      const deadlines = await this.readCredentialDeadlines();
      response.sessionExpiresAt = deadlines.sessionExpiresAt;
      response.accessTokenExpiresAt = deadlines.accessTokenExpiresAt;

      return response;
    } catch (error: unknown) {
      // Handle timeout or other execution errors
      const errorMessage =
        error instanceof Error &&
        'killed' in error &&
        (error as NodeJS.ErrnoException & { killed?: boolean }).killed
          ? 'CLI 상태 확인 시간 초과. 잠시 후 다시 시도해주세요.'
          : 'CLI 상태 확인 중 오류가 발생했습니다.';

      return {
        cliInstalled: false,
        authenticated: false,
        apiKeySet: !!process.env.ANTHROPIC_API_KEY,
        setupCommands: { ...DEFAULT_SETUP_COMMANDS },
        error: errorMessage,
      };
    }
  }
}

// Export singleton instance
export const cliService = new CliService();
