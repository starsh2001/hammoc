/**
 * RU-09.1.1 v2 verify47 #40: the unfinished-move banner's reason templates must not stack
 * punctuation around the reason — every reason in the table ends a sentence (some are two), and
 * a code the table lacks brings the tool's English text or the bare code name.
 */
import { describe, it, expect } from 'vitest';
import en from '../../locales/en/common.json';
import ko from '../../locales/ko/common.json';
import ja from '../../locales/ja/common.json';
import zhCN from '../../locales/zh-CN/common.json';
import es from '../../locales/es/common.json';
import pt from '../../locales/pt/common.json';

type Common = { relocation: { code: Record<string, string>; settle: Record<string, string> } };
const LANGS: Record<string, Common> = { en, ko, ja, 'zh-CN': zhCN, es, pt };
const TEMPLATES = ['planFailed', 'applyFailed', 'applyIncomplete'] as const;
/** A sentence end, then a closing bracket or another sentence/clause mark. */
const STACKED = /[.。!?！？]\s*[)）]|[.。!?！？]\s*[.。;；,，、—]/;

describe('UnfinishedRelocationBanner reason templates', () => {
  for (const [lang, { relocation }] of Object.entries(LANGS)) {
    it(`${lang}: no stacked punctuation for any reason`, () => {
      const details = [
        ...Object.values(relocation.code),
        'Cannot merge Claude project folders: "memory/notes.md" exists in both a and b.',
        'something new happened',
        'SOMETHING_NEW',
      ].map((d) => d.replace(/\{\{path\}\}/g, '/x/y'));
      const stacked: string[] = [];
      for (const key of TEMPLATES) {
        const template = relocation.settle[key];
        expect(template).toContain('{{detail}}');
        for (const detail of details) {
          const text = template.replace('{{detail}}', detail).replace(/\{\{(path|to)\}\}/g, '/x/y');
          if (STACKED.test(text)) stacked.push(`${key}: ${text}`);
        }
      }
      expect(stacked).toEqual([]);
    });
  }
});
