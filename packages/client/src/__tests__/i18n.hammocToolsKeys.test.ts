/**
 * Hammoc built-in tools card i18n keys (Story 61.2, AC 16): the card, the plugin notice and the
 * backup chip notice resolve in all six locales with their values filled in, every defined
 * bundle and tag has a name, and the subtrees carry the same key set everywhere.
 */

import { describe, it, expect } from 'vitest';
import { HAMMOC_TOOL_BUNDLES, HAMMOC_TOOL_BUNDLE_TAGS, HAMMOC_TOOL_PRESETS } from '@hammoc/shared';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

const CASES: Array<{ key: string; vars?: Record<string, string> }> = [
  { key: 'harness.mcp.hammocTools.title' },
  { key: 'harness.mcp.hammocTools.preset.follow', vars: { current: 'CUR' } },
  { key: 'harness.mcp.hammocTools.preset.custom' },
  { key: 'harness.mcp.hammocTools.toolCount', vars: { count: '7' } },
  { key: 'harness.mcp.hammocTools.enabledCount', vars: { on: '29', total: '36' } },
  { key: 'harness.mcp.hammocTools.applyNote' },
  { key: 'harness.mcp.hammocTools.irreversible.label' },
  { key: 'harness.mcp.hammocTools.hamiTitle' },
  { key: 'harness.plugin.hammocToolsNotice' },
  { key: 'harness.plugin.hammocToolsLink' },
  { key: 'backup.assistant.toolsOff', vars: { name: 'Hami' } },
  ...HAMMOC_TOOL_PRESETS.map((p) => ({ key: `harness.mcp.hammocTools.preset.${p}` })),
  ...HAMMOC_TOOL_BUNDLES.map((b) => ({ key: `harness.mcp.hammocTools.bundle.${b.id}` })),
  ...HAMMOC_TOOL_BUNDLE_TAGS.map((tag) => ({ key: `harness.mcp.hammocTools.tag.${tag}` })),
];

function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([key, value]) => {
    // A plural form beside its plain key (`x_one` next to `x`) is a language's own grammar, not an extra key.
    if (/_(zero|one|two|few|many)$/.test(key) && key.replace(/_[a-z]+$/, '') in obj) return [];
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') return leafKeys(value as Record<string, unknown>, path);
    return [path];
  });
}

describe('Hammoc built-in tools i18n keys (Story 61.2)', () => {
  it.each(LOCALES)('%s resolves every key, with every value filled in', (lng) => {
    const t = i18n.getFixedT(lng, 'settings');
    for (const { key, vars } of CASES) {
      const value = t(key, vars);
      expect(value, `${lng} ${key}`).not.toBe(key);
      expect(value, `${lng} ${key}`).not.toContain('{{');
      for (const filled of Object.values(vars ?? {})) expect(value, `${lng} ${key}`).toContain(filled);
    }
  });

  it('keeps all six locales carrying the same card key set', () => {
    const keysOf = (lng: string) => leafKeys(i18n.getResource(lng, 'settings', 'harness.mcp.hammocTools') as Record<string, unknown>).sort();
    const reference = keysOf('en');
    expect(reference.length).toBeGreaterThan(0);
    for (const lng of LOCALES) expect(keysOf(lng), lng).toEqual(reference);
  });
});
