/**
 * RU-11.2 v2 #35 · verify10 New-A: the BMad config panel, its path picker and the context
 * builder painted dark-only colours (light text, dark fills) with no `dark:` pair, so on the
 * default light theme titles, labels, warnings and errors were near-invisible and inputs and
 * dialogs rendered black. Light and dark themes keep the same gray lightness order, so a colour
 * without a `dark:` pair renders the same in both.
 * RU-11.3 v2 #31: the observability panel and its MCP chart, timeline and token attribution
 * chart had the same cause (titles, tool names and labels near-white, selects, bars and the
 * "exact count" button black, error banners pale pink on the light theme).
 *
 * Source scan: every dark-only colour utility in these files must sit beside a `dark:` utility
 * of the same kind (same variant chain and property) on the same line — the light value first,
 * the dark value under `dark:`.
 */

import { describe, it, expect } from 'vitest';

// Raw source of each target file.
const SOURCES = import.meta.glob<string>(
  [
    '../BmadConfigPanel.tsx',
    '../ContextBuilderPanel.tsx',
    '../harness/bmad/*.tsx',
    '../harness/contextBuilder/*.tsx',
    '../ObservabilityPanel.tsx',
    '../harness/observability/*.tsx',
  ],
  { query: '?raw', import: 'default', eager: true },
);

const COLOR_TOKEN = /^((?:[a-z-]+:)*)(text|bg|border)-([a-z]+)-(\d{2,3})(\/\d+)?$/;

/** A colour that only reads on a dark background: light text, dark fill, dark line. */
function isDarkOnly(prop: string, hue: string, shade: number, alpha: boolean): boolean {
  if (prop === 'text') return shade >= 100 && shade <= 400;
  if (prop === 'bg') return shade >= 800 || (shade >= 700 && (hue === 'gray' || alpha));
  return hue === 'gray' ? shade >= 600 : shade >= 700;
}

function findUnpairedDarkColors(source: string): string[] {
  const hits: string[] = [];
  source.split(/\r?\n/).forEach((line, i) => {
    const tokens = line.split(/[\s"'`{}()?,]+/).filter(Boolean);
    for (const token of tokens) {
      const m = COLOR_TOKEN.exec(token);
      if (!m) continue;
      const [, variants, prop, hue, shade, alpha] = m;
      if (variants.split(':').includes('dark')) continue;
      if (!isDarkOnly(prop, hue, Number(shade), Boolean(alpha))) continue;
      if (!tokens.some((t) => t.startsWith(`dark:${variants}${prop}-`))) hits.push(`${i + 1}: ${token}`);
    }
  });
  return hits;
}

describe('RU-11.2 #35 / New-A · RU-11.3 #31 — light-theme colour pairs', () => {
  it('the scanner flags an unpaired dark-only colour and accepts a paired one', () => {
    expect(findUnpairedDarkColors('<h3 className="text-gray-100">')).toEqual(['1: text-gray-100']);
    expect(findUnpairedDarkColors("x ? 'bg-amber-900/30 text-amber-200' : ''")).toHaveLength(2);
    expect(findUnpairedDarkColors('<p className="hover:bg-gray-700">')).toEqual(['1: hover:bg-gray-700']);
    expect(findUnpairedDarkColors('<h3 className="text-gray-900 dark:text-gray-100">')).toEqual([]);
    expect(findUnpairedDarkColors('<b className="hover:bg-gray-100 dark:hover:bg-gray-700">')).toEqual([]);
    // Solid accents read on both themes.
    expect(findUnpairedDarkColors('<b className="bg-blue-600 text-white bg-amber-700 text-amber-50">')).toEqual([]);
  });

  it('covers the panels, the BMad widgets and path picker, the context builder blocks and the observability charts', () => {
    expect(Object.keys(SOURCES)).toHaveLength(15);
  });

  it.each(Object.keys(SOURCES))('%s has no dark-only colour without a dark: pair', (rel) => {
    expect(findUnpairedDarkColors(SOURCES[rel])).toEqual([]);
  });
});
