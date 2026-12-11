/**
 * Guards the Korean line-break rule (RU-13.2 v2 verify8 #20).
 *
 * The browser default (`word-break: normal`) treats every Hangul syllable as a break
 * opportunity, so a Korean sentence can split mid-word and leave one syllable ("다.")
 * alone on the last line. Korean breaks between words, which is `word-break: keep-all`.
 * It must apply to Korean documents only (Japanese/Chinese have no spaces, so keep-all
 * would leave them no break opportunity), be inherited from the root rather than set on
 * every element (an unlayered `*` rule would beat utilities like `break-all` — the same
 * layer trap as verify2 #15), and leave code/terminal/editor text on the default.
 * jsdom does no layout, so this reads index.css; real wrapping is checked by Z-layout.
 */

import { describe, it, expect, afterEach } from 'vitest';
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

const wordBreak = (r: Rule) => /word-break\s*:\s*([\w-]+)/.exec(r.body)?.[1];

describe('Korean line-break rule', () => {
  const rules = leafRules(indexCss);
  const keepAll = rules.filter((r) => wordBreak(r) === 'keep-all');
  const root = document.documentElement;
  const originalLang = root.lang;

  afterEach(() => {
    root.lang = originalLang;
  });

  it('exists', () => {
    expect(keepAll.length).toBeGreaterThan(0);
  });

  it('matches the root of a Korean document only', () => {
    for (const lang of ['ko', 'ko-KR']) {
      root.lang = lang;
      expect(keepAll.some((r) => root.matches(r.prelude)), lang).toBe(true);
    }
    for (const lang of ['ja', 'zh-CN', 'en', 'es', 'pt']) {
      root.lang = lang;
      expect(keepAll.filter((r) => root.matches(r.prelude)).map((r) => r.prelude), lang).toEqual([]);
    }
  });

  it('is inherited from the root inside @layer base, not set on every element', () => {
    for (const r of keepAll) {
      expect(r.layers, r.prelude).toContain('base');
      expect(r.prelude, r.prelude).not.toMatch(/\*/);
    }
  });

  it('leaves code, terminal and editor text on the default break rule', () => {
    root.lang = 'ko';
    const resets = rules.filter((r) => wordBreak(r) === 'normal' && r.layers.includes('base'));
    for (const tag of ['pre', 'code']) {
      const el = document.createElement(tag);
      root.appendChild(el);
      try {
        expect(resets.some((r) => el.matches(r.prelude)), tag).toBe(true);
      } finally {
        el.remove();
      }
    }
    for (const cls of ['cm-content', 'xterm']) {
      const el = document.createElement('div');
      el.className = cls;
      root.appendChild(el);
      try {
        expect(resets.some((r) => el.matches(r.prelude)), cls).toBe(true);
      } finally {
        el.remove();
      }
    }
  });
});
