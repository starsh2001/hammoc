/**
 * RU-10.2.2 v2 verify16 #31 — the person's screen language told to the engine on a snippet send.
 * The send half: handlers/__tests__/websocket.ru1022v2.test.ts; the replay halves:
 * historyParser.test, codexHistoryParser.textAttachment.
 */
import { describe, it, expect } from 'vitest';
import { buildTextAttachmentNote, parseTextAttachmentNote } from '@hammoc/shared';
import {
  buildHumanLanguageNote,
  matchAcceptLanguage,
  resolveHumanLanguage,
  stripHumanLanguageNote,
} from '../humanLanguageNote.js';

describe('humanLanguageNote', () => {
  it('names the language in English with its code', () => {
    expect(buildHumanLanguageNote('ko')).toContain('Korean (ko)');
    expect(buildHumanLanguageNote('zh-CN')).toContain('(zh-CN)');
  });

  it('round-trips: stripping the note gives back the text it was appended to', () => {
    const text = 'You are setting up Hammoc\'s session backup for me.\n\n- step one';
    expect(stripHumanLanguageNote(`${text}${buildHumanLanguageNote('ja')}`)).toBe(text);
    // Behind a text-attachment note, peeled in the order replay peels them.
    const engine = `${text}${buildHumanLanguageNote('ja')}${buildTextAttachmentNote(['/p/a.md'])}`;
    expect(stripHumanLanguageNote(parseTextAttachmentNote(engine).text)).toBe(text);
  });

  it('leaves text without the note, or with it mid-message, as it is', () => {
    expect(stripHumanLanguageNote('plain message')).toBe('plain message');
    const quoted = `see this:${buildHumanLanguageNote('ko')}\nand that`;
    expect(stripHumanLanguageNote(quoted)).toBe(quoted);
  });

  it('prefers the saved language, then the browser language, else tells nothing', () => {
    expect(resolveHumanLanguage('ja', 'ko-KR,ko;q=0.9')).toBe('ja');
    expect(resolveHumanLanguage(undefined, 'ko-KR,ko;q=0.9,en;q=0.8')).toBe('ko');
    expect(resolveHumanLanguage('xx', 'pt-BR')).toBe('pt');
    expect(resolveHumanLanguage(undefined, 'de-DE,fr;q=0.5')).toBeNull();
    expect(resolveHumanLanguage(undefined, undefined)).toBeNull();
  });

  it('matches a Chinese browser to zh-CN (a base-only match dropped it before)', () => {
    expect(matchAcceptLanguage('zh-CN,zh;q=0.9')).toBe('zh-CN');
    expect(matchAcceptLanguage('zh-TW')).toBe('zh-CN');
    expect(matchAcceptLanguage('en;q=0.5, es-MX')).toBe('es');
  });
});
