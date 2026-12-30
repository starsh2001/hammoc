/**
 * GroveSpec node-file Change Log parsing (Epic 42, Story 42.4)
 *
 * Client-side parser for the Change Log section of a node file (tasks/TASK-N.md;
 * specs/SPEC-N.md in GroveSpec 1.0). The FORMATS.md contract pins the section
 * headers ("Headers and field names are fixed and English"). The node detail
 * shows only the Change Log — the rest of the file (Contract, AC, …) is read in
 * the editor (owner decision 2026-12-28, Story BS-55) — so nothing else is parsed.
 *
 * Matching is exact (`## ` prefix stripped + trimmed) against 'Change Log'. A
 * legacy document with a translated header has no Change Log here: the card
 * shows no history, and the editor shows the file.
 *
 * Section splitting reuses the shared `splitMarkdownByH2` (fence-aware, Story
 * 29.1). Its fence tracker only knows backtick/tilde fences — NOT the leading
 * `---` frontmatter block — so a column-0 `## ` YAML comment inside the
 * frontmatter would be misread as a section heading. The frontmatter is
 * therefore stripped BEFORE splitting: only when the first line is `---`,
 * up to the closing `---` line; when the closing line is missing the raw
 * document is parsed as-is (no information loss).
 *
 * Since GroveSpec v0.28.0 a node's Change Log entries live in a file of their
 * own (`<tasks>/changelog/TASK-N.md` — `<specs>/changelog/SPEC-N.md` in 1.0) and the section keeps one link line to
 * it (FORMATS.md "Change Log"); the node detail reads that file too and joins
 * the two through `resolveGrovespecChangeLog`.
 */

import { splitMarkdownByH2 } from '@hammoc/shared';

export interface GrovespecChangeLogEntry {
  /** ISO date when the entry matched `- YYYY-MM-DD — text`; absent otherwise. */
  date?: string;
  text: string;
}

export interface GrovespecTaskDoc {
  /**
   * The section's own entries — the link line to the node's Change Log file excluded;
   * null when the file has no Change Log section.
   */
  changeLog: GrovespecChangeLogEntry[] | null;
  /**
   * The section links the node's Change Log file (GroveSpec v0.28.0): the file
   * alone is then the record. Without the link the section's entries come
   * first and the file's follow (`resolveGrovespecChangeLog`).
   */
  changeLogLinked: boolean;
}

/**
 * Strip a leading YAML frontmatter block. Only applies when the FIRST line is
 * `---`; without a closing `---` the original text is returned unchanged so
 * nothing is silently dropped.
 */
function stripFrontmatter(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines[0]?.trimEnd() !== '---') return raw;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trimEnd() === '---') {
      return lines.slice(i + 1).join('\n');
    }
  }
  return raw;
}

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})/;
const CHANGE_LOG_LINE = /^- (\d{4}-\d{2}-\d{2}) — (.*)$/;
// The runtime's link line (source-evidence.mjs LINK_LINE) and what may follow
// it for it to stand alone: a blank line, another item, a heading, a fence or
// the section's end — never a line that continues it.
const CHANGE_LOG_LINK_LINE = /^- \[[^\]]*\]\(changelog\/(?:SPEC|TASK)-[0-9]+\.md\)[ \t]*$/;
const LINK_BREAK_LINE = /^(?:[-+*]|[0-9]+[.)])[ \t]|^#{1,6}[ \t]/;
const INDENTED_CODE_LINE = /^(?: {4}|\t)/;

/**
 * The line after a link line as the runtime's scanner sees it (core.mjs
 * markdownStructureLines): each comment blanked to one space, an unclosed
 * `<!--` hiding the rest of the line. The link line touches no comment, so the
 * next line starts outside one; an indented-code line stays literal.
 */
function visibleNextLine(line: string): string {
  if (INDENTED_CODE_LINE.test(line)) return line;
  let kept = '';
  let at = 0;
  for (;;) {
    const open = line.indexOf('<!--', at);
    if (open < 0) return kept + line.slice(at);
    kept += `${line.slice(at, open)} `;
    const close = line.indexOf('-->', open + 4);
    if (close < 0) return kept;
    at = close + 3;
  }
}

/**
 * Change Log list lines. With `findLink`, the runtime's link line to the
 * node's Change Log file is taken out and reported instead of read as an
 * entry — only when it stands as the runtime reads it: outside fences and
 * comments, nothing else on the line, alone. The same text anywhere else is
 * history and stays an entry.
 */
function parseChangeLog(
  body: string,
  findLink = false,
): { entries: GrovespecChangeLogEntry[]; linked: boolean } {
  const entries: GrovespecChangeLogEntry[] = [];
  const lines = body.split('\n').map((l) => l.replace(/\r$/, ''));
  let fence: string | null = null;
  let inComment = false;
  let linked = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = FENCE_LINE.exec(line);
    if (f) {
      if (fence === null) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
    }
    const commented = inComment || line.includes('<!--');
    if (fence === null && !f) {
      const open = line.lastIndexOf('<!--');
      if (open >= 0 && line.indexOf('-->', open) < 0) inComment = true;
      else if (inComment && line.includes('-->')) inComment = false;
    }
    if (!line.startsWith('- ')) continue; // non-list lines are ignored
    if (findLink && fence === null && !commented && CHANGE_LOG_LINK_LINE.test(line)) {
      // Fences are decided on the raw line; the rest on what the comments leave.
      const raw = lines[i + 1];
      const next = raw === undefined ? '' : visibleNextLine(raw);
      if (raw === undefined || next.trim() === '' || FENCE_LINE.test(raw) || LINK_BREAK_LINE.test(next)) {
        linked = true;
        continue;
      }
    }
    const m = CHANGE_LOG_LINE.exec(line);
    if (m) {
      entries.push({ date: m[1], text: m[2] });
    } else {
      // Date-less list line — kept verbatim (minus the marker), never dropped.
      entries.push({ text: line.slice(2) });
    }
  }
  return { entries, linked };
}

/** The entries of a node's Change Log file (`# SPEC-N · Change Log`, then the entries). */
export function parseGrovespecChangeLogFile(raw: string): GrovespecChangeLogEntry[] {
  return parseChangeLog(raw).entries;
}

/** The node's Change Log file, beside it: `<dir>/changelog/<id>.md`. */
export function grovespecChangeLogPath(taskFilePath: string): string {
  const slash = taskFilePath.lastIndexOf('/');
  return `${taskFilePath.slice(0, slash + 1)}changelog/${taskFilePath.slice(slash + 1)}`;
}

/**
 * The node's history, read the runtime's one way (source-evidence.mjs
 * changeLogOf): a section that links its file has moved — the file alone is
 * the record; a section without the link is read first and the file after it.
 * `fileEntries` is null when the node has no Change Log file.
 */
export function resolveGrovespecChangeLog(
  doc: GrovespecTaskDoc,
  fileEntries: GrovespecChangeLogEntry[] | null,
): GrovespecChangeLogEntry[] {
  const filed = fileEntries ?? [];
  return doc.changeLogLinked ? filed : [...(doc.changeLog ?? []), ...filed];
}

/**
 * Parse the node file's (first) Change Log section — null when absent; a
 * matched-but-empty section stays an empty list, so presence and content are
 * distinguishable.
 */
export function parseGrovespecTaskDoc(raw: string): GrovespecTaskDoc {
  for (const section of splitMarkdownByH2(stripFrontmatter(raw))) {
    if (section.heading.replace(/^##\s+/, '').trim() === 'Change Log') {
      const { entries, linked } = parseChangeLog(section.body, true);
      return { changeLog: entries, changeLogLinked: linked };
    }
  }
  return { changeLog: null, changeLogLinked: false };
}
