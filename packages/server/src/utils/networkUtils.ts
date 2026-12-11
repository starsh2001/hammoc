/**
 * Network Utilities for Terminal Security
 * Story 17.5: Terminal Security - IP-based access control
 */

import { isIP } from 'net';
import os from 'os';
import type { IncomingHttpHeaders } from 'http';
import type { Socket } from 'socket.io';
import type { Request } from 'express';
import { config } from '../config/index.js';
import { createLogger } from './logger.js';

const log = createLogger('network');

/**
 * Strict IPv4 octet pattern — rejects leading zeros, ports, suffixes.
 * Matches "0"-"255" only (no "01", "127.0.0.1:443", "127.0.0.1abc").
 */
const STRICT_IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]\d|\d)$/;

/**
 * Check if an IP address belongs to a local/private network range.
 * Supports IPv4, IPv6 loopback, and IPv4-mapped IPv6 addresses.
 *
 * Local ranges:
 *   127.0.0.0/8, ::1, 10.0.0.0/8, 192.168.0.0/16, 172.16.0.0/12
 *   ::ffff:<ipv4> variants of the above
 */
export function isLocalIP(ip: string): boolean {
  if (!ip || typeof ip !== 'string') return false;

  // IPv6 loopback
  if (ip === '::1') return true;

  // Strip IPv4-mapped IPv6 prefix (::ffff:x.x.x.x)
  let normalizedIP = ip;
  if (normalizedIP.startsWith('::ffff:')) {
    normalizedIP = normalizedIP.slice(7);
  }

  // Strict IPv4 format check — rejects "127.0.0.1:443", "127.0.0.1abc", etc.
  if (!STRICT_IPV4_RE.test(normalizedIP)) return false;

  const parts = normalizedIP.split('.');
  const octets = parts.map((p) => parseInt(p, 10));
  const [a, b] = octets;

  // 127.0.0.0/8 (loopback)
  if (a === 127) return true;

  // 10.0.0.0/8 (private)
  if (a === 10) return true;

  // 192.168.0.0/16 (private)
  if (a === 192 && b === 168) return true;

  // 172.16.0.0/12 (172.16.x.x ~ 172.31.x.x)
  if (a === 172 && b >= 16 && b <= 31) return true;

  return false;
}

/**
 * Check if an IP is strictly a loopback address (127.0.0.0/8 or ::1).
 * Use this for privileged operations (server restart/update) where
 * even private network IPs should NOT be trusted.
 */
export function isLoopbackIP(ip: string): boolean {
  if (!ip || typeof ip !== 'string') return false;
  if (ip === '::1') return true;
  let normalizedIP = ip;
  if (normalizedIP.startsWith('::ffff:')) {
    normalizedIP = normalizedIP.slice(7);
  }
  if (!STRICT_IPV4_RE.test(normalizedIP)) return false;
  const first = parseInt(normalizedIP.split('.')[0], 10);
  return first === 127;
}

/**
 * Check if the peer (direct TCP connection) is a loopback address.
 * Used to gate whether proxy headers should be trusted — only trust
 * forwarding headers when the immediate connection is from localhost
 * (i.e. cloudflared or nginx running on the same machine).
 */
function isPeerLoopback(peerAddress: string): boolean {
  if (!peerAddress) return false;
  const addr = peerAddress.startsWith('::ffff:') ? peerAddress.slice(7) : peerAddress;
  return addr === '127.0.0.1' || addr === '::1';
}

/**
 * Validate and sanitize an IP string from a proxy header.
 * Returns the IP if valid, empty string otherwise.
 */
function validateIP(value: string | undefined): string {
  if (!value) return '';
  const trimmed = value.trim();
  // Use Node.js built-in net.isIP for strict validation
  if (isIP(trimmed) === 0) return '';
  return trimmed;
}

/**
 * Extract the rightmost valid IP from a comma-separated X-Forwarded-For header.
 * The rightmost entry is the one added by the closest trusted proxy, which is
 * the most reliable — leftmost entries can be attacker-injected.
 *
 * Format: "client, proxy1, proxy2" — rightmost is added by our proxy.
 * Returns empty string if no valid IP found.
 */
function extractRightmostIP(headerValue: string | undefined): string {
  if (!headerValue) return '';
  const parts = headerValue.split(',');
  // Walk from right to find the first valid non-private IP,
  // or fall back to the rightmost valid IP
  for (let i = parts.length - 1; i >= 0; i--) {
    const candidate = parts[i].trim();
    if (candidate && isIP(candidate) !== 0) {
      return candidate;
    }
  }
  return '';
}

/**
 * Read proxy headers to determine real client IP.
 * Priority: X-Forwarded-For > X-Real-IP > CF-Connecting-IP.
 * Returns empty string if no valid proxy header found.
 *
 * X-Forwarded-For comes first because its rightmost entry is the one header value
 * every proxy writes itself — nginx and Caddy append the peer they saw, and
 * Cloudflare appends the visitor before cloudflared relays it. CF-Connecting-IP
 * is only trustworthy when Cloudflare is the proxy: nginx/Caddy pass a
 * client-sent copy through untouched, so ranking it first let any visitor pick
 * their own throttle key (or a loopback / private address) per request.
 */
function extractFromProxyHeaders(headers: Record<string, string | string[] | undefined>): string {
  // X-Forwarded-For is standard for reverse proxies (Cloudflare included)
  const forwarded = extractRightmostIP(headers['x-forwarded-for'] as string | undefined);
  if (forwarded) return forwarded;
  // X-Real-IP is used by nginx
  const realIP = validateIP(headers['x-real-ip'] as string | undefined);
  if (realIP) return realIP;
  // CF-Connecting-IP: last resort for a Cloudflare setup that relays no X-Forwarded-For
  const cfIP = validateIP(headers['cf-connecting-ip'] as string | undefined);
  if (cfIP) return cfIP;
  return '';
}

/**
 * Extract client IP address from a Socket.io socket.
 * When TRUST_PROXY is enabled AND the direct peer is loopback,
 * reads proxy headers to get the real client IP.
 * Otherwise uses socket.handshake.address directly (safe for direct connections).
 */
export function extractClientIP(socket: Socket): string {
  const peerAddress = socket.handshake.address || '';
  if (config.server.trustProxy && isPeerLoopback(peerAddress)) {
    const proxyIP = extractFromProxyHeaders(socket.handshake.headers);
    if (proxyIP) return proxyIP;
  }
  return peerAddress;
}

/**
 * Extract client IP address from an Express request.
 * When TRUST_PROXY is enabled AND the direct peer is loopback,
 * reads proxy headers to get the real client IP.
 * Otherwise uses req.socket.remoteAddress directly.
 */
export function extractRequestIP(req: Request): string {
  const peerAddress = req.socket.remoteAddress || '';
  if (config.server.trustProxy && isPeerLoopback(peerAddress)) {
    const proxyIP = extractFromProxyHeaders(req.headers);
    if (proxyIP) return proxyIP;
  }
  return peerAddress;
}

/**
 * Headers a reverse proxy or tunnel adds on behalf of the client it relays.
 * A browser never sends these on its own.
 */
const FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
];

/**
 * Whether a request carries proxy forwarding headers — i.e. a loopback peer
 * is a proxy relaying someone else, not a program running on this machine.
 * Loopback-only bypasses (MCP endpoint, launcher token) require its absence.
 */
export function hasForwardingHeaders(headers: IncomingHttpHeaders | undefined): boolean {
  if (!headers) return false;
  return FORWARDING_HEADERS.some((name) => headers[name] !== undefined);
}

/** Throttle key of the server computer itself (127.0.0.0/8, ::1). */
export const LOOPBACK_THROTTLE_KEY = 'loopback';

/**
 * Bucket key for per-client throttling (login attempts). Loopback addresses
 * share LOOPBACK_THROTTLE_KEY; IPv4 (including the IPv4-mapped IPv6 form)
 * keys on the full address; IPv6 keys on its /64, because one subscriber is
 * routinely handed a whole /64 and could otherwise try a fresh address on
 * every attempt.
 */
export function throttleKeyForIP(ip: string): string {
  if (!ip) return 'unknown';
  if (isLoopbackIP(ip)) return LOOPBACK_THROTTLE_KEY;
  const mapped = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  if (isIP(mapped) === 4) return mapped;
  if (isIP(ip) !== 6) return ip;

  // Expand `::` and an embedded IPv4 tail, then keep the first four hextets.
  let addr = ip.split('%')[0].toLowerCase();
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    const o = tail.split('.').map((part) => parseInt(part, 10));
    addr = `${addr.slice(0, lastColon + 1)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const [head, rest] = addr.split('::');
  const headGroups = head ? head.split(':') : [];
  const restGroups = rest ? rest.split(':') : [];
  const groups = rest === undefined
    ? headGroups
    : [...headGroups, ...new Array(8 - headGroups.length - restGroups.length).fill('0'), ...restGroups];
  return `${groups.slice(0, 4).map((g) => parseInt(g || '0', 16).toString(16)).join(':')}::/64`;
}

/** Throttle bucket of the client behind a request (same IP judgment as every other check). */
export function clientThrottleKey(req: Request): string {
  return throttleKeyForIP(extractRequestIP(req));
}

let warnedUntrustedLocalProxy = false;
let warnedRemoteProxy = false;

/**
 * One-time server-log warnings for a proxy setup that leaves every client
 * looking like the proxy itself: login throttling then lumps all visitors into
 * one bucket, and local-network-only features see every proxied visitor as
 * local. Diagnostic only — nothing about the request changes.
 */
export function warnIfProxyMisconfigured(req: Request): void {
  if (warnedUntrustedLocalProxy && warnedRemoteProxy) return;
  if (!hasForwardingHeaders(req.headers)) return;
  const peer = req.socket?.remoteAddress || '';
  if (isPeerLoopback(peer)) {
    if (!config.server.trustProxy && !warnedUntrustedLocalProxy) {
      warnedUntrustedLocalProxy = true;
      log.warn(
        'Requests are reaching Hammoc through a reverse proxy or tunnel on this machine, but proxy trust is off. ' +
        'Every visitor looks like 127.0.0.1: one visitor\'s failed logins lock everyone out, and local-network-only ' +
        'features (the terminal) are open to anyone signed in through the proxy. Restart with --trust-proxy (TRUST_PROXY=true).'
      );
    }
    return;
  }
  if (config.server.trustProxy && !warnedRemoteProxy) {
    warnedRemoteProxy = true;
    log.warn(
      `Proxy headers arrived from ${peer}, which is not this machine. Forwarded client addresses are trusted only ` +
      'from a proxy on the same machine, so every visitor counts as that proxy for login throttling. ' +
      'Run the reverse proxy on the Hammoc host, or connect it over loopback.'
    );
  }
}

/** Test seam: re-arm the one-time proxy warnings. */
export function resetProxyWarningsForTests(): void {
  warnedUntrustedLocalProxy = false;
  warnedRemoteProxy = false;
}

/** Whether a host names only this machine: `localhost` or a loopback IP. */
export function isLoopbackHost(host: string): boolean {
  return host.toLowerCase() === 'localhost' || isLoopbackIP(host);
}

/**
 * Check if the server binding address is an external interface.
 * Returns true for 0.0.0.0, ::, or non-loopback/non-localhost addresses.
 */
export function isExternalBinding(host: string): boolean {
  if (!host) return false;
  return !isLoopbackHost(host);
}

/** First non-internal IPv4 of this machine — where the LAN reaches an all-interfaces bind. */
export function firstLanIPv4(interfaces = os.networkInterfaces()): string | null {
  for (const addrs of Object.values(interfaces)) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address;
    }
  }
  return null;
}

/**
 * The hosts a server bound to `bindHost` answers on, in the order to offer them.
 * All interfaces: localhost and the LAN. `localhost`, 127.0.0.1 and ::1: localhost
 * alone. Any other address (127.0.0.2, one NIC, a host name): that address alone —
 * localhost does not reach it, and neither does another NIC. Never empty.
 */
export function reachableHosts(bindHost: string, interfaces = os.networkInterfaces()): string[] {
  if (bindHost === '0.0.0.0' || bindHost === '::') {
    const lanIP = firstLanIPv4(interfaces);
    return lanIP ? ['localhost', lanIP] : ['localhost'];
  }
  if (bindHost.toLowerCase() === 'localhost' || bindHost === '127.0.0.1' || bindHost === '::1') {
    return ['localhost'];
  }
  return [bindHost];
}

/** A host as it goes in a URL — an IPv6 literal takes brackets. */
export function hostForUrl(host: string): string {
  return isIP(host) === 6 ? `[${host}]` : host;
}
