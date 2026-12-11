/**
 * GroveSpec task-document body parsing (Epic 42, Story 42.4)
 *
 * Client-side parser for the fixed body sections of tasks/TASK-N.md. The
 * FORMATS.md contract pins the section headers ("Headers and field names are
 * fixed and English"; order: Overview · Requirements · Contract · AC ·
 * Subtasks · Change Log) — the node detail consumes only Contract / AC /
 * Change Log (epic AC2, SM Decision 3), so everything else is left untouched.
 *
 * Matching is exact (`## ` prefix stripped + trimmed) against 'Contract' /
 * 'AC' / 'Change Log'. Legacy documents with translated headers therefore
 * produce zero or partial matches — that is the intended degrade input, not
 * an error (hasFixedSections=false renders the "no fixed sections" notice).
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
 * own (`<tasks>/changelog/TASK-N.md`) and the section keeps one link line to
 * it (FORMATS.md "Change Log"); the node detail reads that file too and joins
 * the two through `resolveGrovespecChangeLog`.
 */

import { splitMarkdownByH2 } from '@hammoc/shared';

/**
 * One AC item. The bundled task template writes AC as plain `- ` items, never
 * ticked (the spec seal covers AC), with indented sub-items under a claim
 * (FORMATS.md "`AC`: plain `- ` items … an existing `[ ]`/`[x]` still reads").
 */
export interface GrovespecAcItem {
  /** Tick state of a `- [ ]` / `- [x]` item; null for a plain `- ` item. */
  checked: boolean | null;
  text: string;
  /** The item's indented sub-items (the fixture, the edge), verbatim. */
  details?: string[];
}

export interface GrovespecChangeLogEntry {
  /** ISO date when the entry matched `- YYYY-MM-DD — text`; absent otherwise. */
  date?: string;
  text: string;
}

export interface GrovespecTaskDoc {
  /** Contract section body verbatim (prose + deferral markers), null when absent. */
  contract: string | null;
  acItems: GrovespecAcItem[] | null;
  /** The section's own entries — the link line to the node's Change Log file excluded. */
  changeLog: GrovespecChangeLogEntry[] | null;
  /**
   * The section links the node's Change Log file (GroveSpec v0.28.0): the file
   * alone is then the record. Without the link the section's entries come
   * first and the file's follow (`resolveGrovespecChangeLog`).
   */
  changeLogLinked: boolean;
  /** True when at least one of the three fixed sections matched. */
  hasFixedSections: boolean;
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

// The runtime's list grammar (core.mjs LIST_MARKER): `-`/`*`/`+` or `1.`/`1)`,
// then an optional `[ ]`/`[x]`/`[X]` box.
const AC_ITEM_LINE = /^(\s*)(?:[-*+]|\d+[.)])[ \t]+(?:\[([ xX])\][ \t]+)?(.*)$/;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})/;
const CHANGE_LOG_LINE = /^- (\d{4}-\d{2}-\d{2}) — (.*)$/;
// The runtime's link line (source-evidence.mjs LINK_LINE) and what may follow
// it for it to stand alone: a blank line, another item, a heading, a fence or
// the section's end — never a line that continues it.
const CHANGE_LOG_LINK_LINE = /^- \[[^\]]*\]\(changelog\/TASK-[0-9]+\.md\)[ \t]*$/;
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
 * Column-0 list items are AC items (ticked, or plain as the bundled template
 * writes them); indented list items belong to the item above. Lines inside a
 * code fence are an example, never an item — the section split is
 * fence-aware, so the items are too.
 */
function parseAcItems(body: string): GrovespecAcItem[] {
  const items: GrovespecAcItem[] = [];
  let fence: string | null = null;
  for (const line of body.split('\n')) {
    const f = FENCE_LINE.exec(line);
    if (f) {
      if (fence === null) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const m = AC_ITEM_LINE.exec(line);
    if (!m) continue;
    const [, indent, box, text] = m;
    if (indent === '') {
      items.push({ checked: box === undefined ? null : box !== ' ', text });
    } else if (items.length > 0) {
      const parent = items[items.length - 1];
      parent.details = [...(parent.details ?? []), box === undefined ? text : `[${box}] ${text}`];
    }
  }
  return items;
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

/** The entries of a node's Change Log file (`# TASK-N · Change Log`, then the entries). */
export function parseGrovespecChangeLogFile(raw: string): GrovespecChangeLogEntry[] {
  return parseChangeLog(raw).entries;
}

/** The node's Change Log file, beside its Task: `<tasks>/changelog/TASK-N.md`. */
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
 * Parse the three fixed body sections the node detail displays. Absent
 * sections yield null fields; a matched-but-empty section stays non-null so
 * presence and content are distinguishable.
 */
export function parseGrovespecTaskDoc(raw: string): GrovespecTaskDoc {
  const sections = splitMarkdownByH2(stripFrontmatter(raw));

  let contract: string | null = null;
  let acItems: GrovespecAcItem[] | null = null;
  let changeLog: GrovespecChangeLogEntry[] | null = null;
  let changeLogLinked = false;

  for (const section of sections) {
    const heading = section.heading.replace(/^##\s+/, '').trim();
    if (heading === 'Contract' && contract === null) {
      contract = section.body;
    } else if (heading === 'AC' && acItems === null) {
      acItems = parseAcItems(section.body);
    } else if (heading === 'Change Log' && changeLog === null) {
      ({ entries: changeLog, linked: changeLogLinked } = parseChangeLog(section.body, true));
    }
  }

  return {
    contract,
    acItems,
    changeLog,
    changeLogLinked,
    hasFixedSections: contract !== null || acItems !== null || changeLog !== null,
  };
}
