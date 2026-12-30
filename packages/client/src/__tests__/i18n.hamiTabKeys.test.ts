/**
 * Story 63.5 i18n keys (AC 15): Hami's tab, window, button, bubbles and the bubble switches
 * resolve in all six locales with their values filled in, and the new subtrees carry the
 * same key set everywhere except the plural forms the language adds (es · pt · en `_one`).
 */

import { describe, it, expect } from 'vitest';
import i18n from '../i18n';
import { HAMI_BUBBLE_KINDS } from '../utils/hamiBubbles';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

const CASES: Array<{ key: string; vars?: Record<string, string | number> }> = [
  { key: 'hami.tab.title', vars: { name: 'Mo' } },
  { key: 'hami.tab.branches', vars: { name: 'Mo' } },
  { key: 'hami.tab.sent', vars: { name: 'Mo' } },
  { key: 'hami.tab.viewSent' },
  { key: 'hami.tab.openScreen', vars: { name: 'Mo' } },
  { key: 'hami.tab.inputAria', vars: { name: 'Mo' } },
  { key: 'hami.tab.send', vars: { name: 'Mo' } },
  { key: 'hami.tab.error.disabled' },
  ...['relocating', 'engine', 'other'].map((k) => ({ key: `hami.tab.error.${k}`, vars: { name: 'Mo' } })),
  { key: 'hami.window.label', vars: { name: 'Mo' } },
  { key: 'hami.fab.label', vars: { name: 'Mo' } },
  { key: 'hami.fab.counts', vars: { count: 1 } },
  { key: 'hami.fab.counts', vars: { count: 10 } },
  { key: 'hami.fab.talk', vars: { name: 'Mo' } },
  // Only Hami's reply names the assistant.
  ...HAMI_BUBBLE_KINDS.map((k) => ({ key: `hami.bubble.kind.${k}`, ...(k === 'hamiReply' ? { vars: { name: 'Mo' } } : {}) })),
  { key: 'hami.bubble.many', vars: { count: 4 } },
  { key: 'hami.bubble.andMore', vars: { project: 'billing', count: 1 } },
  { key: 'hami.bubble.andMore', vars: { project: 'billing', count: 3 } },
  { key: 'hami.bubble.decisions', vars: { count: 1 } },
  { key: 'hami.bubble.decisions', vars: { count: 2 } },
  { key: 'hami.bubble.open' },
  { key: 'hami.bubble.close' },
  { key: 'hami.settings.bubbles.title' },
  { key: 'hami.settings.bubbles.hint', vars: { name: 'Mo' } },
];

function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') return leafKeys(value as Record<string, unknown>, path);
    return [path];
  });
}

describe("Hami's tab i18n keys (Story 63.5)", () => {
  it.each(LOCALES)('%s resolves every key, with every value filled in', (lng) => {
    const t = i18n.getFixedT(lng, 'common');
    for (const { key, vars } of CASES) {
      const value = t(key, vars);
      expect(value, `${lng} ${key}`).not.toBe(key);
      expect(value, `${lng} ${key}`).not.toContain('{{');
      for (const filled of Object.values(vars ?? {})) expect(value, `${lng} ${key}`).toContain(String(filled));
    }
  });

  it.each(['hami.tab', 'hami.window', 'hami.bubble', 'hami.fab', 'hami.settings.bubbles'])('%s carries the same keys in all six locales', (path) => {
    const keysOf = (lng: string) => leafKeys(i18n.getResource(lng, 'common', path) as Record<string, unknown>)
      .map((k) => k.replace(/_one$/, ''))
      .filter((k, i, all) => all.indexOf(k) === i)
      .sort();
    const reference = keysOf('en');
    expect(reference.length).toBeGreaterThan(0);
    for (const lng of LOCALES) expect(keysOf(lng), lng).toEqual(reference);
  });

  it('the retired button label with decisions is gone', () => {
    for (const lng of LOCALES) expect(i18n.exists('hami.fab.labelWithDecisions', { lng, ns: 'common' }), lng).toBe(false);
  });

  it("the Hami card's retired looks left no keys behind (Story 63.6)", () => {
    for (const lng of LOCALES) {
      for (const key of ['hami.meetTitle', 'hami.meetTitleCustom', 'hami.idle']) {
        expect(i18n.exists(key, { lng, ns: 'common' }), `${lng} ${key}`).toBe(false);
      }
    }
  });
});
