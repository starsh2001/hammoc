/**
 * RU-11.2 v2 #33 · #34: the context builder's words must match what it does now, in every language.
 *
 *  - #33 the reference-file picker has its own title (no "{{key}}" slot to leak an internal key
 *    into), and the `≈` tooltip no longer promises precise tokens "after observability ships" —
 *    Story 31.3 kept size ÷ 4 and left the exact count to the observability panel's button.
 *  - #34 the registered note no longer says the hook is "regenerated on every change" — since
 *    Story 62.2 one shared runner reads only the manifest a person applied.
 */

import { describe, it, expect } from 'vitest';
import i18n from '../../../../../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

/** The retired "regenerated on every change" wording, per language. */
const RETIRED_REGENERATE: Record<(typeof LOCALES)[number], RegExp> = {
  en: /regenerat/i,
  ko: /재생성/,
  ja: /再生成/,
  'zh-CN': /重新生成/,
  es: /regenera/i,
  pt: /regenera/i,
};

const settings = (lng: string) => i18n.getResourceBundle(lng, 'settings') as {
  harness: {
    contextBuilder: { registeredNote: string; files: { pickerTitle: string; tokenApproxNote: string } };
    observability: { tokens: { exactButton: string } };
  };
};

describe.each(LOCALES)('context builder wording — %s', (lng) => {
  it('#33 the file picker has its own title with no key slot', () => {
    const title = settings(lng).harness.contextBuilder.files.pickerTitle;
    expect(title).toBeTruthy();
    expect(title).not.toContain('{{');
  });

  it('#33 the ≈ tooltip names the heuristic and where the exact count is', () => {
    const s = settings(lng).harness;
    expect(s.contextBuilder.files.tokenApproxNote).toContain('÷ 4');
    expect(s.contextBuilder.files.tokenApproxNote).toContain(s.observability.tokens.exactButton);
  });

  it('#34 the registered note does not promise regeneration on every change', () => {
    expect(settings(lng).harness.contextBuilder.registeredNote).not.toMatch(RETIRED_REGENERATE[lng]);
  });
});
