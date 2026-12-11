/**
 * RU-01.2.1 v2 #47 (verify30 신규-A ⓒ): a "summarize from here" summary enters the new branch
 * behind a fixed header saying it summarizes what followed this point and stands in for those
 * messages. Without it the new branch's model read the summary as another conversation's.
 * The header is composed from the server bundles in the request's language — every language
 * must carry its own wording.
 */

import { describe, it, expect } from 'vitest';
import i18next from '../i18n.js';

const LANGUAGES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;
const KEY = 'ws.summary.continuationHeader';

describe('summary continuation header (RU-01.2.1 v2 #47)', () => {
  it('exists in every language, in that language', () => {
    const headers = LANGUAGES.map((lng) => i18next.getFixedT(lng)(KEY));
    for (const header of headers) {
      expect(header).not.toBe(KEY);
      expect(header.startsWith('[')).toBe(true);
    }
    expect(new Set(headers).size).toBe(LANGUAGES.length);
  });

  it('says the summary covers what followed this point and replaces those messages', () => {
    const en = i18next.getFixedT('en')(KEY);
    expect(en).toMatch(/after this point/);
    expect(en).toMatch(/replaced by the summary/);
    expect(en).toMatch(/already happened/);
    expect(i18next.getFixedT('ko')(KEY)).toMatch(/^\[이 지점 뒤에 이어진 대화의 요약\]/);
  });
});
