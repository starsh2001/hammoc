/**
 * Korean particles stay with the bracket they follow (RU-13.2 v2 verify22 #29).
 *
 * The Korean root rule `word-break: keep-all` (index.css) only removes break
 * opportunities between letters. Between a closing bracket and the next letter the
 * Unicode line-break rules still allow a break, so a particle written right after a
 * bracket — "붙여넣기(Ctrl+V)로" — could be left alone at the start of the next
 * line. CSS has no property for that pair; U+2060 WORD JOINER forbids a break on
 * both sides (UAX #14 LB11) and is invisible (screen readers skip it).
 *
 * Only the closing side is joined: an opening bracket carries its whole group to
 * the next line, so nothing is stranded there, and joining it would only make long
 * runs that overflow narrow boxes.
 */

export const WORD_JOINER = '⁠';

const CLOSING_BEFORE_HANGUL = /([)\]」』》〉])(?=[가-힣])/g;

/** Inserts U+2060 between a closing bracket and a Hangul syllable right after it. */
export function joinParticleAfterBracket(text: string): string {
  return text.replace(CLOSING_BEFORE_HANGUL, `$1${WORD_JOINER}`);
}

export function isKoreanLanguage(lng: string | null | undefined): boolean {
  return lng === 'ko' || (typeof lng === 'string' && lng.startsWith('ko-'));
}

/**
 * A sentence the server worded (REST error, socket `error` toast, turn error card),
 * joined when the screen language is Korean. Applied where it is shown, so stored
 * and copied text stays as the server sent it.
 */
export function joinServerSentence(text: string, lng: string | null | undefined): string {
  return isKoreanLanguage(lng) ? joinParticleAfterBracket(text) : text;
}
