/**
 * RU-13.3 v2 #39: the service worker takes API writes (PUT · PATCH) out of its own path with
 * static routing, so a leaving page's last save is not handed to it first. The logout POST
 * still passes through it (#20), and a browser without static routing installs as before.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('workbox-precaching', () => ({ precacheAndRoute: vi.fn() }));
vi.mock('workbox-routing', () => ({ registerRoute: vi.fn() }));
vi.mock('workbox-strategies', () => ({ CacheFirst: class {}, NetworkFirst: class {}, NetworkOnly: class {} }));
vi.mock('workbox-expiration', () => ({ ExpirationPlugin: class {} }));

class FakeURLPattern {
  constructor(readonly init: { pathname: string }) {}
}

type Rule = { condition: { urlPattern: FakeURLPattern; requestMethod: string }; source: string };

function installEvent(addRoutes?: (rules: Rule[]) => Promise<void>) {
  const waited: Promise<unknown>[] = [];
  const event = Object.assign(new Event('install'), {
    waitUntil: (p: Promise<unknown>) => { waited.push(p); },
    ...(addRoutes ? { addRoutes } : {}),
  });
  return { event, waited };
}

describe('service worker — API writes skip the worker (RU-13.3 v2 #39)', () => {
  beforeEach(async () => {
    vi.resetModules();
    Object.assign(self, { skipWaiting: vi.fn(), clients: { claim: vi.fn() }, __WB_MANIFEST: [] });
    vi.stubGlobal('URLPattern', FakeURLPattern);
    await import('../sw');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('install routes PUT and PATCH under /api/ to the network, and nothing else', async () => {
    const addRoutes = vi.fn(async (_rules: Rule[]) => undefined);
    const { event, waited } = installEvent(addRoutes);
    self.dispatchEvent(event);
    await Promise.all(waited);
    expect(addRoutes).toHaveBeenCalledTimes(1);
    const rules = addRoutes.mock.calls[0][0];
    expect(rules.map((r) => r.condition.requestMethod).sort()).toEqual(['PATCH', 'PUT']);
    for (const rule of rules) {
      expect(rule.source).toBe('network');
      expect(rule.condition.urlPattern.init).toEqual({ pathname: '/api/*' });
    }
  });

  it('a browser refusing the rules still installs the worker', async () => {
    const { event, waited } = installEvent(vi.fn(async () => { throw new TypeError('unsupported condition'); }));
    self.dispatchEvent(event);
    await expect(Promise.all(waited)).resolves.toBeDefined();
  });

  it('a browser without static routing installs without it', () => {
    const { event, waited } = installEvent();
    expect(() => self.dispatchEvent(event)).not.toThrow();
    expect(waited).toHaveLength(0);
  });
});
