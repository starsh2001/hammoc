/**
 * Story 40.1: Hammoc MCP session-token registry (Epic 40 foundation).
 *
 * Maps opaque, server-generated tokens to the Hammoc session + project context an
 * incoming MCP tool call must be bound to. The token rides in the
 * `Authorization: Bearer <token>` header of the runtime-injected HTTP MCP server
 * config (SDK `mcpServers` / CLI `--mcp-config`); the endpoint reverses it here so a
 * tool call resolves to the exact session/project that spawned the engine.
 *
 * Design guardrails (Dev Notes §세션 바인딩 설계 가드레일):
 *  - OPAQUE token + server-side mapping. The token encodes NOTHING (no sessionId, no
 *    project path), so a re-key can move the mapping without invalidating the token,
 *    and a leaked URL/log line reveals no session identity.
 *  - In-memory is the system of record. A server restart re-issues tokens (the engine
 *    is re-created too); a stale-cache bug would be worse than a restart — this mirrors
 *    accountInfoService's "restart is cheaper than a stale-cache bug" stance.
 *  - Re-key mirror. When the SDK assigns a different sessionId, {@link McpSessionRegistry.rekey}
 *    moves the mapping (called from websocket `rekeyStream`), so a token baked into a
 *    resident engine's turn-1 query keeps resolving across the re-key.
 *
 * The judgment surface (issue / resolve / rekey / expiry / bearer parsing / loopback+token
 * authorization) is intentionally free of any socket or Express coupling so it can be unit
 * covered directly, following the 38.3 `stopStrategy` / 38.7 `residencyActivation` precedent.
 */

import { randomBytes } from 'node:crypto';
import { isLoopbackIP } from './networkUtils.js';

/**
 * Origin allow-check for an MCP request (Story 40.2 Task 7 — DNS-rebinding belt-and-suspenders).
 *
 * ⚠️ The subtle part: the legitimate MCP clients (the SDK / CLI engine's `fetch`) are NOT browsers,
 * so they send NO `Origin` header — Origin is a browser-only concept. A DNS-rebinding attacker, by
 * contrast, drives the request from a browser page whose Origin is their own domain (rebinding only
 * moves the DNS answer to 127.0.0.1; the page's Origin stays the attacker's host). Therefore:
 *
 *   · Origin ABSENT              → ALLOW  (a normal local SDK/CLI client — requiring Origin would
 *                                          break the 40.1 no-Origin handshake)
 *   · Origin present, loopback   → ALLOW  (a same-machine browser tool, harmless)
 *   · Origin present, non-loopback → DENY (a cross-origin browser — the rebinding attacker)
 *   · Origin present, unparseable → DENY  (well-formed browsers always send a valid Origin)
 *
 * The 256-bit opaque token already defeats rebinding (browser JS cannot learn the token), so this
 * is defense-in-depth, added ahead of the 40.2+ side-effect (write) tools.
 */
export function isAllowedMcpOrigin(origin: string | undefined | null): boolean {
  if (!origin) return true; // no Origin → non-browser local client (SDK/CLI). Allow.
  let host: string;
  try {
    host = new URL(origin).hostname;
  } catch {
    return false; // malformed Origin → hostile
  }
  if (host === 'localhost') return true;
  // Strip IPv6 brackets (`[::1]` → `::1`) before the loopback test.
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return isLoopbackIP(bare);
}

/** The Hammoc context a resolved token binds an MCP tool call to. */
export interface McpSessionContext {
  /** Hammoc session id (mirrors any SDK re-key via {@link McpSessionRegistry.rekey}). */
  sessionId: string;
  /** Project slug used to scope reads (e.g. `snippetService.list({ projectSlug })`). */
  projectSlug?: string;
  /** Absolute project working directory, for tools that need the raw path later (40.2+). */
  projectPath?: string;
}

interface RegistryEntry extends McpSessionContext {
  /** Unix ms the token was last (re)issued — refreshed each turn a live session sends. */
  issuedAt: number;
}

/**
 * Sliding TTL. issueForSession is called on every turn of a live session, refreshing
 * issuedAt — so a token only lapses if its session goes this long with no activity AND
 * was never torn down (a leaked-but-abandoned token). Generous by design: the real
 * lifecycle is revoke-on-teardown, and an over-eager expiry would silently drop tools
 * from a long-lived resident session. Defense-in-depth, not the primary bound.
 */
export const MCP_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/** Generate an opaque, unguessable token (256 bits, URL-safe — headers/config-safe). */
export function generateOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Pure expiry judgment (unit-testable without the registry). */
export function isTokenExpired(issuedAt: number, nowMs: number, ttlMs: number = MCP_TOKEN_TTL_MS): boolean {
  return nowMs - issuedAt >= ttlMs;
}

/**
 * Extract the bearer token from an `Authorization` header value. Case-insensitive
 * scheme, tolerant of surrounding whitespace. Returns undefined when absent/malformed.
 */
export function parseBearerToken(headerValue: string | undefined | null): string | undefined {
  if (!headerValue || typeof headerValue !== 'string') return undefined;
  const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(headerValue);
  return match ? match[1] : undefined;
}

/**
 * Read the Hammoc context stashed on the validated token by the MCP endpoint guard
 * (`req.auth.extra.hammoc` → tool handler `extra.authInfo.extra.hammoc`). Shared by the
 * tool registrars (Story 40.3+) — lives here, next to the context type it returns, so
 * registrar modules don't have to import it back out of hammocMcpService (cycle-free).
 */
export function contextFromExtra(extra: { authInfo?: { extra?: Record<string, unknown> } }): McpSessionContext | undefined {
  const raw = extra.authInfo?.extra?.hammoc;
  return raw && typeof raw === 'object' ? (raw as McpSessionContext) : undefined;
}

/** Discriminated result of the loopback + token guard. */
export type McpAuthResult =
  | { ok: true; context: McpSessionContext }
  | { ok: false; status: number; code: string; message: string };

/**
 * Loopback + token authorization for an MCP request (AC3). Composed from pure inputs so it
 * can be unit covered by injecting a fake resolver — the endpoint wires the real registry.
 *
 * Rejection order matters: the network boundary (loopback-only, private IPs untrusted — the
 * same bar as server-restart privileged ops) is checked before the token so a non-loopback
 * caller learns nothing about token validity. A loopback request that carries proxy forwarding
 * headers (`forwarded`) was relayed by a reverse proxy or tunnel on this machine for a remote
 * client — the local engine never sends them — so it fails the boundary too. All rejections are
 * terminal HTTP errors that leave the engine session untouched (graceful degradation → the tool
 * is simply not exposed).
 */
export function authorizeMcpRequest(
  input: { ip: string; bearer: string | undefined; origin?: string | undefined; forwarded?: boolean },
  resolve: (token: string) => McpSessionContext | null,
): McpAuthResult {
  if (input.forwarded || !isLoopbackIP(input.ip)) {
    return { ok: false, status: 403, code: 'MCP_NOT_LOOPBACK', message: 'MCP endpoint is loopback-only' };
  }
  // DNS-rebinding guard (belt-and-suspenders, ahead of write tools). A no-Origin request is a
  // legitimate local SDK/CLI client and passes; a cross-origin BROWSER request is rejected before
  // the token is even consulted, so a rebinding page learns nothing about token validity.
  if (!isAllowedMcpOrigin(input.origin)) {
    return { ok: false, status: 403, code: 'MCP_BAD_ORIGIN', message: 'cross-origin request rejected' };
  }
  if (!input.bearer) {
    return { ok: false, status: 401, code: 'MCP_NO_TOKEN', message: 'missing session token' };
  }
  const context = resolve(input.bearer);
  if (!context) {
    return { ok: false, status: 401, code: 'MCP_BAD_TOKEN', message: 'invalid or expired session token' };
  }
  return { ok: true, context };
}

/**
 * In-memory token ⇄ session/project registry. Singleton per server process
 * (see {@link mcpSessionRegistry}).
 */
export class McpSessionRegistry {
  private readonly tokenToEntry = new Map<string, RegistryEntry>();
  private readonly sessionToToken = new Map<string, string>();

  // Injectable for deterministic unit tests; production uses the real clock / CSPRNG.
  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly mint: () => string = generateOpaqueToken,
  ) {}

  /**
   * Issue (or refresh) the token bound to a session. Idempotent per sessionId: a resident
   * engine reuses its turn-1 query — and thus the turn-1 token — across turns, so the same
   * session must always map to the same token. Re-issuing refreshes the context (project may
   * be re-derived) and slides the TTL forward.
   */
  issueForSession(sessionId: string, context: Omit<McpSessionContext, 'sessionId'>): string {
    const existing = this.sessionToToken.get(sessionId);
    if (existing) {
      const entry = this.tokenToEntry.get(existing);
      if (entry) {
        entry.projectSlug = context.projectSlug;
        entry.projectPath = context.projectPath;
        entry.issuedAt = this.now();
        return existing;
      }
      // Torn map (token evicted but session pointer stale) — fall through to mint fresh.
      this.sessionToToken.delete(sessionId);
    }
    const token = this.mint();
    this.tokenToEntry.set(token, {
      sessionId,
      projectSlug: context.projectSlug,
      projectPath: context.projectPath,
      issuedAt: this.now(),
    });
    this.sessionToToken.set(sessionId, token);
    return token;
  }

  /** Reverse a token to its bound context, or null when unknown/expired. */
  resolve(token: string): McpSessionContext | null {
    const entry = this.tokenToEntry.get(token);
    if (!entry) return null;
    if (isTokenExpired(entry.issuedAt, this.now())) {
      // Lazy sweep of the lapsed entry so a later re-issue mints cleanly.
      this.tokenToEntry.delete(token);
      if (this.sessionToToken.get(entry.sessionId) === token) {
        this.sessionToToken.delete(entry.sessionId);
      }
      return null;
    }
    return { sessionId: entry.sessionId, projectSlug: entry.projectSlug, projectPath: entry.projectPath };
  }

  /**
   * Story 40.5: mint a token WITHOUT touching the session→token reverse index. For a FORK
   * send: the fork stream's key at send time is the parent session id (web fork) or a
   * temp key (MCP spawn-fork), and `issueForSession` would either hand back the PARENT's
   * token (idempotent hit — the 40.1 mis-binding this closes) or pollute the reverse
   * index with a throwaway key. A detached token resolves immediately ({@link resolve}
   * reads only tokenToEntry); the fork's real id is attached later via
   * {@link rebindToken} (rekeyStream's isFork branch). A fork that dies before init
   * leaves an orphan entry that simply lapses via the TTL sweep.
   */
  issueDetachedToken(context: McpSessionContext): string {
    const token = this.mint();
    this.tokenToEntry.set(token, {
      sessionId: context.sessionId,
      projectSlug: context.projectSlug,
      projectPath: context.projectPath,
      issuedAt: this.now(),
    });
    return token;
  }

  /**
   * Story 40.5: move a DETACHED token onto its final session id once the SDK assigns it
   * (fork init). Also sets the reverse index, so the fork's LATER turns' idempotent
   * `issueForSession` reuse this same token instead of minting a second one. The parent's
   * own token/pointer are never touched. No-op on an unknown token; refreshes the TTL
   * (the fork just proved liveness).
   */
  rebindToken(token: string, newSessionId: string): void {
    const entry = this.tokenToEntry.get(token);
    if (!entry) return;
    entry.sessionId = newSessionId;
    entry.issuedAt = this.now();
    this.sessionToToken.set(newSessionId, token);
  }

  /**
   * Mirror an SDK re-key: move the token mapping from oldSessionId to newSessionId without
   * minting a new token (the resident query already carries the old token in its headers).
   * No-op when the ids match or the old session has no token.
   */
  rekey(oldSessionId: string, newSessionId: string): void {
    if (oldSessionId === newSessionId) return;
    const token = this.sessionToToken.get(oldSessionId);
    if (!token) return;
    const entry = this.tokenToEntry.get(token);
    this.sessionToToken.delete(oldSessionId);
    this.sessionToToken.set(newSessionId, token);
    if (entry) entry.sessionId = newSessionId;
  }

  /** Revoke a session's token on teardown (engine close / session end). */
  revokeBySession(sessionId: string): void {
    const token = this.sessionToToken.get(sessionId);
    if (token) this.tokenToEntry.delete(token);
    this.sessionToToken.delete(sessionId);
  }

  /** Test/introspection helper — number of live tokens. */
  get size(): number {
    return this.tokenToEntry.size;
  }
}

/** Process-wide singleton — the endpoint and the engine-wiring path share this instance. */
export const mcpSessionRegistry = new McpSessionRegistry();
