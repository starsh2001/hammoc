/**
 * Story 40.1 (Task 3 / Task 10): unit coverage for the MCP session-token registry.
 *
 * Pure judgment only — no socket/Express harness (38.3 stopStrategy / 38.7
 * residencyActivation precedent). Covers: opaque-token issue idempotency, reverse
 * resolution, re-key mirror, teardown revoke, sliding-TTL expiry, bearer parsing,
 * and the loopback + token authorization guard (3 rejection classes + accept).
 */

import { describe, it, expect } from 'vitest';
import {
  McpSessionRegistry,
  authorizeMcpRequest,
  generateOpaqueToken,
  isTokenExpired,
  parseBearerToken,
  isAllowedMcpOrigin,
  MCP_TOKEN_TTL_MS,
  type McpSessionContext,
} from '../mcpSessionRegistry.js';

describe('generateOpaqueToken', () => {
  it('mints an unguessable url-safe token that encodes nothing', () => {
    const a = generateOpaqueToken();
    const b = generateOpaqueToken();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/); // base64url — no +, /, =
    expect(a.length).toBeGreaterThanOrEqual(43); // 256 bits base64url
  });
});

describe('parseBearerToken', () => {
  it('extracts the token from a well-formed header (scheme case-insensitive)', () => {
    expect(parseBearerToken('Bearer abc123')).toBe('abc123');
    expect(parseBearerToken('bearer abc123')).toBe('abc123');
    expect(parseBearerToken('  Bearer   abc123  ')).toBe('abc123');
  });
  it('returns undefined for absent/malformed headers', () => {
    expect(parseBearerToken(undefined)).toBeUndefined();
    expect(parseBearerToken(null)).toBeUndefined();
    expect(parseBearerToken('')).toBeUndefined();
    expect(parseBearerToken('Basic abc123')).toBeUndefined();
    expect(parseBearerToken('abc123')).toBeUndefined();
  });
});

describe('isTokenExpired', () => {
  it('is false within the TTL and true at/after it', () => {
    expect(isTokenExpired(1000, 1000, 5000)).toBe(false);
    expect(isTokenExpired(1000, 5999, 5000)).toBe(false);
    expect(isTokenExpired(1000, 6000, 5000)).toBe(true);
    expect(isTokenExpired(1000, 9999, 5000)).toBe(true);
  });
  it('defaults to the 7-day sliding TTL', () => {
    expect(isTokenExpired(0, MCP_TOKEN_TTL_MS - 1)).toBe(false);
    expect(isTokenExpired(0, MCP_TOKEN_TTL_MS)).toBe(true);
  });
});

describe('McpSessionRegistry', () => {
  // Deterministic clock + counter token minter for reproducible assertions.
  function makeRegistry(startMs = 1_000) {
    let now = startMs;
    let n = 0;
    const reg = new McpSessionRegistry(
      () => now,
      () => `tok-${++n}`,
    );
    return { reg, setNow: (ms: number) => { now = ms; }, advance: (ms: number) => { now += ms; } };
  }

  it('issues a token and reverses it to the bound context', () => {
    const { reg } = makeRegistry();
    const token = reg.issueForSession('sess-1', { projectSlug: 'proj-a', projectPath: '/p/a' });
    expect(token).toBe('tok-1');
    expect(reg.resolve(token)).toEqual<McpSessionContext>({
      sessionId: 'sess-1',
      projectSlug: 'proj-a',
      projectPath: '/p/a',
    });
  });

  it('is idempotent per session — same session returns the same token across turns', () => {
    const { reg } = makeRegistry();
    const t1 = reg.issueForSession('sess-1', { projectSlug: 'proj-a' });
    const t2 = reg.issueForSession('sess-1', { projectSlug: 'proj-a' });
    expect(t2).toBe(t1);
    expect(reg.size).toBe(1);
  });

  it('refreshes context and slides the TTL on re-issue', () => {
    const { reg, advance } = makeRegistry();
    const token = reg.issueForSession('sess-1', { projectSlug: 'old' });
    advance(MCP_TOKEN_TTL_MS - 1); // still alive
    const again = reg.issueForSession('sess-1', { projectSlug: 'new' }); // slides issuedAt to now
    expect(again).toBe(token);
    advance(MCP_TOKEN_TTL_MS - 1); // would have expired off the ORIGINAL issue, but the slide saved it
    expect(reg.resolve(token)?.projectSlug).toBe('new');
  });

  it('resolves unknown tokens to null', () => {
    const { reg } = makeRegistry();
    expect(reg.resolve('never-issued')).toBeNull();
  });

  it('expires a token past the sliding TTL and sweeps it', () => {
    const { reg, advance } = makeRegistry();
    const token = reg.issueForSession('sess-1', { projectSlug: 'proj-a' });
    advance(MCP_TOKEN_TTL_MS);
    expect(reg.resolve(token)).toBeNull();
    expect(reg.size).toBe(0); // lazily swept
  });

  it('mirrors an SDK re-key: the token keeps resolving under the new sessionId', () => {
    const { reg } = makeRegistry();
    const token = reg.issueForSession('sess-old', { projectSlug: 'proj-a' });
    reg.rekey('sess-old', 'sess-new');
    const resolved = reg.resolve(token);
    expect(resolved).not.toBeNull();
    expect(resolved!.sessionId).toBe('sess-new');
    expect(resolved!.projectSlug).toBe('proj-a');
    // Re-issuing under the NEW id returns the SAME token (mapping moved, not duplicated).
    expect(reg.issueForSession('sess-new', { projectSlug: 'proj-a' })).toBe(token);
    expect(reg.size).toBe(1);
  });

  it('re-key is a no-op when ids match or the old session is unknown', () => {
    const { reg } = makeRegistry();
    const token = reg.issueForSession('sess-1', {});
    reg.rekey('sess-1', 'sess-1'); // identical
    reg.rekey('ghost', 'other'); // unknown old
    expect(reg.resolve(token)?.sessionId).toBe('sess-1');
    expect(reg.size).toBe(1);
  });

  it('revokes a token on teardown', () => {
    const { reg } = makeRegistry();
    const token = reg.issueForSession('sess-1', { projectSlug: 'proj-a' });
    reg.revokeBySession('sess-1');
    expect(reg.resolve(token)).toBeNull();
    expect(reg.size).toBe(0);
    // A fresh issue after revoke mints a NEW token.
    expect(reg.issueForSession('sess-1', {})).toBe('tok-2');
  });

  // Story 40.5 — fork binding precision (issueDetachedToken / rebindToken)
  describe('issueDetachedToken / rebindToken (Story 40.5)', () => {
    it('detached issue resolves immediately but leaves the parent binding untouched', () => {
      const { reg } = makeRegistry();
      const parentToken = reg.issueForSession('parent', { projectSlug: 'proj-a' });
      const forkToken = reg.issueDetachedToken({ sessionId: 'parent', projectSlug: 'proj-a', projectPath: '/p/a' });
      expect(forkToken).not.toBe(parentToken);
      // resolve reads tokenToEntry only — the detached token is live from mint time.
      expect(reg.resolve(forkToken)).toEqual({ sessionId: 'parent', projectSlug: 'proj-a', projectPath: '/p/a' });
      // The parent's session→token pointer was NOT overwritten: idempotent issue still
      // returns the PARENT token, not the detached one.
      expect(reg.issueForSession('parent', { projectSlug: 'proj-a' })).toBe(parentToken);
      expect(reg.size).toBe(2);
    });

    it('rebind moves the token to the fork id and registers the reverse index for later idempotent reuse', () => {
      const { reg } = makeRegistry();
      const parentToken = reg.issueForSession('parent', { projectSlug: 'proj-a' });
      const forkToken = reg.issueDetachedToken({ sessionId: 'parent', projectSlug: 'proj-a' });
      reg.rebindToken(forkToken, 'fork-id');
      // The fork's first-turn calls now attribute to the FORK session…
      expect(reg.resolve(forkToken)?.sessionId).toBe('fork-id');
      // …the parent's own token still attributes to the parent (mutual isolation)…
      expect(reg.resolve(parentToken)?.sessionId).toBe('parent');
      // …and the fork's NEXT turn's idempotent issue reuses the SAME token (no second mint).
      expect(reg.issueForSession('fork-id', { projectSlug: 'proj-a' })).toBe(forkToken);
      expect(reg.size).toBe(2);
    });

    it('rebind slides the TTL forward (the fork just proved liveness)', () => {
      const { reg, advance } = makeRegistry();
      const forkToken = reg.issueDetachedToken({ sessionId: 'parent' });
      advance(MCP_TOKEN_TTL_MS - 1);
      reg.rebindToken(forkToken, 'fork-id'); // refreshes issuedAt
      advance(MCP_TOKEN_TTL_MS - 1); // would have lapsed off the mint time
      expect(reg.resolve(forkToken)?.sessionId).toBe('fork-id');
    });

    it('rebind on an unknown token is a no-op', () => {
      const { reg } = makeRegistry();
      reg.rebindToken('ghost-token', 'fork-id');
      expect(reg.size).toBe(0);
      expect(reg.resolve('ghost-token')).toBeNull();
    });

    it('revoking the fork after rebind leaves the parent intact (and vice versa)', () => {
      const { reg } = makeRegistry();
      const parentToken = reg.issueForSession('parent', {});
      const forkToken = reg.issueDetachedToken({ sessionId: 'parent' });
      reg.rebindToken(forkToken, 'fork-id');
      reg.revokeBySession('fork-id');
      expect(reg.resolve(forkToken)).toBeNull();
      expect(reg.resolve(parentToken)?.sessionId).toBe('parent');
      reg.revokeBySession('parent');
      expect(reg.resolve(parentToken)).toBeNull();
      expect(reg.size).toBe(0);
    });

    it('a detached token that never rebinds simply lapses via the TTL (orphan cleanup)', () => {
      const { reg, advance } = makeRegistry();
      const forkToken = reg.issueDetachedToken({ sessionId: 'parent' });
      advance(MCP_TOKEN_TTL_MS);
      expect(reg.resolve(forkToken)).toBeNull();
      expect(reg.size).toBe(0); // lazily swept
    });
  });
});

describe('authorizeMcpRequest (loopback + token guard)', () => {
  const ctx: McpSessionContext = { sessionId: 'sess-1', projectSlug: 'proj-a' };
  const goodResolve = (t: string) => (t === 'valid' ? ctx : null);

  it('accepts a loopback request bearing a valid token', () => {
    const result = authorizeMcpRequest({ ip: '127.0.0.1', bearer: 'valid' }, goodResolve);
    expect(result).toEqual({ ok: true, context: ctx });
  });

  it('accepts IPv4-mapped IPv6 loopback (::ffff:127.0.0.1)', () => {
    const result = authorizeMcpRequest({ ip: '::ffff:127.0.0.1', bearer: 'valid' }, goodResolve);
    expect(result.ok).toBe(true);
  });

  it('rejects a non-loopback caller BEFORE checking the token (private IPs untrusted)', () => {
    const result = authorizeMcpRequest({ ip: '192.168.1.50', bearer: 'valid' }, goodResolve);
    expect(result).toMatchObject({ ok: false, status: 403, code: 'MCP_NOT_LOOPBACK' });
  });

  it('rejects a loopback request relayed by a proxy or tunnel on this machine', () => {
    // Behind a same-host tunnel every remote caller arrives from 127.0.0.1; the
    // forwarding headers it adds are what tell it apart from the local engine.
    const result = authorizeMcpRequest({ ip: '127.0.0.1', bearer: 'valid', forwarded: true }, goodResolve);
    expect(result).toMatchObject({ ok: false, status: 403, code: 'MCP_NOT_LOOPBACK' });
  });

  it('rejects a loopback caller with no token', () => {
    const result = authorizeMcpRequest({ ip: '::1', bearer: undefined }, goodResolve);
    expect(result).toMatchObject({ ok: false, status: 401, code: 'MCP_NO_TOKEN' });
  });

  it('rejects a loopback caller with an unknown/expired token', () => {
    const result = authorizeMcpRequest({ ip: '127.0.0.1', bearer: 'wrong' }, goodResolve);
    expect(result).toMatchObject({ ok: false, status: 401, code: 'MCP_BAD_TOKEN' });
  });

  // Story 40.2 — Origin (DNS-rebinding) guard, placed AFTER loopback but BEFORE the token.
  it('accepts a loopback request with NO Origin (the legitimate SDK/CLI client path)', () => {
    const result = authorizeMcpRequest({ ip: '127.0.0.1', bearer: 'valid', origin: undefined }, goodResolve);
    expect(result).toEqual({ ok: true, context: ctx });
  });

  it('accepts a same-machine loopback Origin', () => {
    const result = authorizeMcpRequest({ ip: '127.0.0.1', bearer: 'valid', origin: 'http://localhost:5173' }, goodResolve);
    expect(result.ok).toBe(true);
  });

  it('rejects a cross-origin browser request BEFORE the token (DNS-rebinding attacker)', () => {
    const result = authorizeMcpRequest({ ip: '127.0.0.1', bearer: 'valid', origin: 'http://evil.example.com' }, goodResolve);
    expect(result).toMatchObject({ ok: false, status: 403, code: 'MCP_BAD_ORIGIN' });
  });
});

describe('isAllowedMcpOrigin (Story 40.2 DNS-rebinding guard)', () => {
  it('allows an absent Origin — a non-browser local client sends none (the crucial trap)', () => {
    expect(isAllowedMcpOrigin(undefined)).toBe(true);
    expect(isAllowedMcpOrigin(null)).toBe(true);
    expect(isAllowedMcpOrigin('')).toBe(true);
  });

  it('allows loopback origins (localhost / 127.x / [::1])', () => {
    expect(isAllowedMcpOrigin('http://localhost')).toBe(true);
    expect(isAllowedMcpOrigin('http://localhost:3000')).toBe(true);
    expect(isAllowedMcpOrigin('http://127.0.0.1:8787')).toBe(true);
    expect(isAllowedMcpOrigin('http://127.5.5.5')).toBe(true);
    expect(isAllowedMcpOrigin('http://[::1]:8080')).toBe(true);
    expect(isAllowedMcpOrigin('https://127.0.0.1')).toBe(true);
  });

  it('rejects a non-loopback (cross-origin) Origin', () => {
    expect(isAllowedMcpOrigin('http://evil.example.com')).toBe(false);
    expect(isAllowedMcpOrigin('https://attacker.test')).toBe(false);
    expect(isAllowedMcpOrigin('http://192.168.1.10')).toBe(false);
  });

  it('rejects a malformed Origin (a real browser always sends a valid one)', () => {
    expect(isAllowedMcpOrigin('not a url')).toBe(false);
  });
});
