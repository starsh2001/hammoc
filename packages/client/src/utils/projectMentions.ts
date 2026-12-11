/**
 * Project mentions (Story 63.4) — the pure half of the `@` project reference in
 * the Hami input: find the open `@` token at the caret, list the projects it can
 * pick, put a pick into the text, keep the chips in step with the text, and
 * build the reference line a send appends.
 *
 * A chip lives as long as its `@name` token is in the text (SM 결정 2): the input
 * is a plain textarea, so the chip row shows "the picks still in the text" and
 * the line carries their exact slugs. Picks sharing a name keep as many chips as
 * the text has tokens of that name, dropping the latest pick first (owner Q66 ⓐ).
 */

import { projectFolderName, type ProjectInfo } from '@hammoc/shared';

/** A picked project — the folder name the text shows and the slug the line sends. */
export interface ProjectMention {
  slug: string;
  name: string;
}

/** An open `@` token: where its `@` sits and the filter typed after it. */
export interface MentionToken {
  start: number;
  query: string;
}

/**
 * The reference line's head. Read by the model, not a person — never translated.
 * The server's capability guide explains the same literal (hammocCapabilityGuide.ts).
 */
export const PROJECT_REFERENCE_HEAD = 'Projects: ';

const isSpace = (ch: string | undefined) => ch !== undefined && /\s/.test(ch);
/** A character that would continue a name, so `@app` inside `@app-two` is not a token. */
const continuesName = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}_-]/u.test(ch);

/** A project's folder name — the shared rule the server's notices also read (RU-05.1 v2 #14). */
export { projectFolderName };

/**
 * The `@` token the caret ends, or null. The `@` starts the text or follows a
 * space / newline (so `name@host` never opens), and the filter between it and
 * the caret has no space.
 */
export function findMentionToken(text: string, caret: number): MentionToken | null {
  if (caret < 1 || caret > text.length) return null;
  // The caret must end the token — typing inside a word does not open the list.
  if (caret < text.length && !isSpace(text[caret])) return null;
  let i = caret - 1;
  while (i >= 0 && text[i] !== '@' && !isSpace(text[i])) i--;
  if (i < 0 || text[i] !== '@') return null;
  if (i > 0 && !isSpace(text[i - 1])) return null;
  return { start: i, query: text.slice(i + 1, caret) };
}

/**
 * The projects the list offers, in the server's recent-activity order: never the
 * residence, hidden ones only while the project list shows them (SM 결정 3), and
 * a filter matching the folder name or the path, case-insensitively.
 */
export function filterMentionCandidates(projects: ProjectInfo[], query: string, showHidden: boolean): ProjectInfo[] {
  const q = query.toLowerCase();
  return projects.filter((p) => {
    if (p.isRepresentativeResidence) return false;
    if (p.hidden && !showHidden) return false;
    if (!q) return true;
    return projectFolderName(p.originalPath).toLowerCase().includes(q) || p.originalPath.toLowerCase().includes(q);
  });
}

/** Replace the token with `@name ` and put the caret after it. */
export function applyMentionPick(text: string, token: MentionToken, caret: number, name: string): { text: string; caret: number } {
  const rest = text.slice(caret);
  const inserted = `@${name}${rest.startsWith(' ') ? '' : ' '}`;
  return { text: `${text.slice(0, token.start)}${inserted}${rest}`, caret: token.start + name.length + 2 };
}

/** Add a pick unless that project is already picked (one chip per slug). */
export function addMention(mentions: ProjectMention[], mention: ProjectMention): ProjectMention[] {
  return mentions.some((m) => m.slug === mention.slug) ? mentions : [...mentions, mention];
}

/** `@name` stands as a token at `i`: after a space or the start, not continued by a name character. */
function isTokenAt(text: string, i: number, name: string): boolean {
  if (!text.startsWith(`@${name}`, i)) return false;
  if (i > 0 && !isSpace(text[i - 1])) return false;
  return !continuesName(text[i + name.length + 1]);
}

/**
 * Start offsets of every `@name` token in the text. A sentence's full stop may follow a
 * name (`@web.`), so a longer picked name standing on the same `@` takes it — `@app` inside
 * `@app.v2` is app.v2's token, not app's (RU-03.2.2 v2 #5).
 */
function tokenStarts(text: string, name: string, picked: readonly string[] = []): number[] {
  const needle = `@${name}`;
  const longer = picked.filter((other) => other.length > name.length && other.startsWith(name));
  const starts: number[] = [];
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) {
    if (!isTokenAt(text, i, name)) continue;
    if (longer.some((other) => isTokenAt(text, i, other))) continue;
    starts.push(i);
  }
  return starts;
}

/**
 * The picks whose `@name` token is still in the text, in pick order. Two picked projects
 * can share a folder name, and their tokens are the same text, so a name keeps as many
 * picks as it has tokens — the earliest picks first, the later ones leave as their
 * tokens go (RU-03.2.2 v2 #26, owner Q66 ⓐ).
 */
export function visibleMentions(mentions: ProjectMention[], text: string): ProjectMention[] {
  const names = mentions.map((m) => m.name);
  const left = new Map<string, number>();
  return mentions.filter((m) => {
    const count = left.get(m.name) ?? tokenStarts(text, m.name, names).length;
    left.set(m.name, count - 1);
    return count > 0;
  });
}

/** The text without any `@name` token, each with the one space after it — the other picks' tokens stay. */
export function removeMentionTokens(text: string, name: string, otherPicks: readonly string[] = []): string {
  let out = text;
  for (const start of tokenStarts(text, name, otherPicks).reverse()) {
    let end = start + name.length + 1;
    if (out[end] === ' ') end++;
    out = out.slice(0, start) + out.slice(end);
  }
  return out;
}

/** `Projects: @a = slugA, @b = slugB`, or '' with no picks. */
export function buildReferenceLine(mentions: ProjectMention[]): string {
  if (mentions.length === 0) return '';
  return `${PROJECT_REFERENCE_HEAD}${mentions.map((m) => `@${m.name} = ${m.slug}`).join(', ')}`;
}

/** The text a send carries: the person's words, then a blank line and the reference line. */
export function appendReferenceLine(text: string, mentions: ProjectMention[]): string {
  const line = buildReferenceLine(mentions);
  return line ? `${text}\n\n${line}` : text;
}
