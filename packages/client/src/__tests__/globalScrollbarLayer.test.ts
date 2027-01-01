/**
 * Guards the global scrollbar rules' cascade layer (RU-13.2 v2 verify2 #15).
 *
 * Tailwind v4 emits arbitrary-property utilities such as `[scrollbar-width:none]`
 * inside `@layer utilities`, and an unlayered declaration beats every layered one
 * regardless of specificity. The global "thin scrollbar" defaults must therefore
 * live in `@layer base`, or they silently override every element that asks to hide
 * its scrollbar (chip rows, tab rows). jsdom does not compute cascade layers, so
 * this reads index.css and checks where the rules sit.
 */

import { describe, it, expect } from 'vitest';
import indexCss from '../index.css?raw';

const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');

interface Rule { prelude: string; body: string; layers: string[] }

/** Leaf rules (no nested blocks) with the `@layer` names that enclose them. */
function leafRules(css: string): Rule[] {
  const src = stripComments(css);
  const stack: string[] = [];
  const rules: Rule[] = [];
  let buf = '';
  const hasChild: boolean[] = [];
  for (const ch of src) {
    if (ch === '{') {
      stack.push(buf.trim());
      if (hasChild.length) hasChild[hasChild.length - 1] = true;
      hasChild.push(false);
      buf = '';
    } else if (ch === '}') {
      const prelude = stack.pop() ?? '';
      const nested = hasChild.pop();
      if (!nested) {
        const layers = stack.filter((p) => p.startsWith('@layer')).map((p) => p.slice('@layer'.length).trim());
        rules.push({ prelude, body: buf, layers });
      }
      buf = '';
    } else if (ch === ';' && stack.length === 0) {
      buf = '';
    } else {
      buf += ch;
    }
  }
  return rules;
}

describe('global scrollbar rules', () => {
  const rules = leafRules(indexCss);
  const scrollbarRules = rules.filter(
    (r) => /scrollbar-(width|color)\s*:/.test(r.body) || r.prelude.includes('::-webkit-scrollbar'),
  );

  it('exist', () => {
    expect(scrollbarRules.length).toBeGreaterThan(0);
  });

  it('all sit in @layer base so element utilities like [scrollbar-width:none] win', () => {
    const offenders = scrollbarRules.filter((r) => !r.layers.includes('base')).map((r) => r.prelude);
    expect(offenders).toEqual([]);
  });
});
