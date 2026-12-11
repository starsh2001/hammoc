/**
 * The person's Hammoc screen language, told to the engine (RU-10.2.2 v2 verify16 #31).
 *
 * A send whose first line is a `%snippet` reference hands the engine the resolved
 * snippet INSTEAD of anything the person typed, so the conversation holds no trace of
 * the person's language. A bundled snippet that opens a question-and-answer
 * conversation ("talk to me in the language I use with you") then has only its own
 * English to go by. The server knows the language — the person's saved choice, or
 * their browser's — so it is appended to the ENGINE copy of such a send, the same way
 * and in the same place as the text-attachment path note.
 *
 * Like that note, the engine copy is what the transcript records, so replay peels the
 * line back off ({@link stripHumanLanguageNote}); the builder and the stripper sit
 * together so a wording change has to touch both.
 */
import { SUPPORTED_LANGUAGES } from '@hammoc/shared';

const NOTE_PREFIX = '[Hammoc screen language of the person you are talking to: ';

/**
 * Match an `Accept-Language` header against SUPPORTED_LANGUAGES, best quality first.
 * A tag matches a supported code exactly (case-insensitive, so `zh-cn` → `zh-CN`), or
 * by its base language (`ko-KR` → `ko`, `zh-TW` → `zh-CN`) the way the client's
 * browser-language detection falls back. Returns null when nothing matches.
 */
export function matchAcceptLanguage(header: string | undefined): string | null {
  if (!header) return null;
  const parts = header.split(',').map((part) => {
    const [tag, qStr] = part.trim().split(';q=');
    return { tag: tag.trim().toLowerCase(), q: qStr ? parseFloat(qStr) : 1.0 };
  }).sort((a, b) => b.q - a.q);
  const supported = SUPPORTED_LANGUAGES as readonly string[];
  for (const { tag } of parts) {
    if (!tag) continue;
    const exact = supported.find((code) => code.toLowerCase() === tag);
    if (exact) return exact;
    const base = tag.split('-')[0];
    const byBase = supported.find((code) => code.toLowerCase().split('-')[0] === base);
    if (byBase) return byBase;
  }
  return null;
}

/**
 * The person's language as the screen shows it: their saved choice, else their
 * browser's (`Accept-Language`). Null when neither names a supported language —
 * then nothing is told rather than a guess.
 */
export function resolveHumanLanguage(
  savedLanguage: string | undefined,
  acceptLanguage: string | undefined,
): string | null {
  if (savedLanguage && (SUPPORTED_LANGUAGES as readonly string[]).includes(savedLanguage)) {
    return savedLanguage;
  }
  return matchAcceptLanguage(acceptLanguage);
}

function languageLabel(code: string): string {
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(code);
    if (name && name !== code) return `${name} (${code})`;
  } catch {
    // Fall through to the bare code.
  }
  return code;
}

/** The engine-only line for `code`, starting with the blank line that separates it. */
export function buildHumanLanguageNote(code: string): string {
  return `\n\n${NOTE_PREFIX}${languageLabel(code)}. Until they write to you themselves, talk to them in this language; once they do, use the language they write in.]`;
}

// Tail-anchored — the note is always appended after the snippet text. The body
// excludes `]` and newlines, so a failed match is linear.
const NOTE_PATTERN = /\[Hammoc screen language of the person you are talking to: [^\n\]]+\]$/;

/** Inverse of {@link buildHumanLanguageNote}: the text without the note. */
export function stripHumanLanguageNote(text: string): string {
  const match = text.match(NOTE_PATTERN);
  if (!match || match.index === undefined) return text;
  return text.slice(0, match.index).trimEnd();
}
