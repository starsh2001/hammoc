/**
 * Server Configuration
 * Story 4.6: Environment-based configuration for chat settings
 */

import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { LogLevel, parseLogLevel } from '@hammoc/shared';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Read root package.json for metadata (works in dev and npm install)
function readPackageMeta() {
  const pkgPath = path.resolve(__dirname, '..', '..', '..', '..', 'package.json');
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    return {
      name: pkg.name ?? 'hammoc',
      version: pkg.version ?? '0.0.0',
      description: pkg.description ?? '',
      license: pkg.license ?? '',
      author: typeof pkg.author === 'string' ? { name: pkg.author } : (pkg.author ?? {}),
      repository: typeof pkg.repository === 'string'
        ? { url: pkg.repository }
        : (pkg.repository ?? {}),
      homepage: pkg.homepage ?? '',
    };
  } catch {
    return {
      name: 'hammoc',
      version: process.env.npm_package_version || '0.0.0',
      description: '',
      license: '',
      author: {},
      repository: {},
      homepage: '',
    };
  }
}

/**
 * Server configuration object
 * Centralized configuration management with environment variable support
 */
export const config = {
  /**
   * Chat-related settings
   */
  chat: {
    /**
     * Chat response timeout in milliseconds
     * Default: 300000 (5 minutes)
     * Activity-based: resets on every message the SDK engine actually sends
     * (streamed deltas, tool_progress heartbeats, retry/status notices) — a
     * merely pending stream is not activity, so a frozen engine times out.
     * Compaction, which the engine runs silently, is kept alive by its
     * `status: compacting` declaration (chatService wrapGenerator).
     * Configurable via CHAT_TIMEOUT_MS environment variable
     */
    timeoutMs: parseInt(process.env.CHAT_TIMEOUT_MS || '300000', 10),
  },

  /**
   * Server settings
   */
  server: {
    port: parseInt(process.env.PORT || '3000', 10),
    host: process.env.HOST || '0.0.0.0',
    /**
     * Enable trust for reverse proxy headers (X-Forwarded-For, CF-Connecting-IP).
     * MUST be set to 'true' when running behind Cloudflare Tunnel, nginx, etc.
     * Without this, isLocalIP() checks are bypassed because all requests
     * appear to come from 127.0.0.1 through the proxy.
     * Default: false (direct connections only)
     */
    trustProxy: process.env.TRUST_PROXY === 'true',
  },

  /**
   * CORS settings (shared by Express and WebSocket)
   * Set CORS_ORIGIN to restrict allowed origins (e.g. 'https://hammoc.example.com').
   * Default: true (reflects request origin — suitable for local/VPN use only)
   */
  cors: {
    // Production default is CORS OFF (same-origin app — the server serves the
    // client). The old default reflected EVERY origin with credentials, so any
    // same-site page on another port (e.g. a project's dev server an agent
    // starts) could call the authenticated API and read the responses.
    // Dev keeps reflection: the Vite client (5173) talks to the socket on the
    // server port cross-origin. CORS_ORIGIN still overrides both.
    origin: (process.env.CORS_ORIGIN as string) ||
      (process.env.NODE_ENV !== 'production' ? (true as const) : (false as const)),
    methods: ['GET', 'POST'] as string[],
    credentials: true as const,
  },

  /**
   * Logging settings
   * LOG_LEVEL env var: ERROR | WARN | INFO | DEBUG | VERBOSE
   */
  logging: {
    level: parseLogLevel(process.env.LOG_LEVEL) ??
      (process.env.NODE_ENV === 'production' ? LogLevel.INFO : LogLevel.DEBUG),
  },

  /**
   * Telegram notification settings (optional)
   * Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to enable
   */
  telegram: {
    botToken: process.env.TELEGRAM_BOT_TOKEN || '',
    chatId: process.env.TELEGRAM_CHAT_ID || '',
    enabled: !!process.env.TELEGRAM_BOT_TOKEN && !!process.env.TELEGRAM_CHAT_ID,
  },

  /**
   * Terminal PTY settings (Story 17.1)
   * Guard logic: checkTerminalAccess() in websocket handler
   * Controlled only by TERMINAL_ENABLED env var (default: true)
   */
  terminal: {
    enabled: process.env.TERMINAL_ENABLED !== 'false',
    shellTimeout: parseInt(process.env.SHELL_TIMEOUT || '30000', 10),
    maxSessions: parseInt(process.env.MAX_TERMINAL_SESSIONS || '10', 10),
  },

  /**
   * Debug / diagnostics gate (Story BS-6)
   * HAMMOC_DEBUG=1 activates the debug section in the settings page, where all
   * diagnostic toggles (CLI traces, log levels, test endpoints) can be flipped at
   * runtime instead of via individual env vars. When unset the section is hidden and
   * the original env vars still work as fallbacks (backward compatible).
   */
  debug: {
    enabled: process.env.HAMMOC_DEBUG === '1' || process.env.HAMMOC_DEBUG === 'true',
  },

  /**
   * Package metadata from root package.json
   */
  pkg: readPackageMeta(),
} as const;

export type Config = typeof config;
