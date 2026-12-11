/**
 * Snippet Resolver — Parse and resolve %snippet references
 * Story BS-2: Prompt Snippet System
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SnippetItem } from '@hammoc/shared';
import { fileURLToPath } from 'node:url';
import { realPathEscapes } from './pathContainment.js';

const SNIPPETS_DIR = '.hammoc/snippets';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_SNIPPETS_DIR = path.resolve(__dirname, '..', 'snippets');
const MAX_FILE_SIZE = 102_400; // 100KB
const NAME_RE = /^[a-zA-Z0-9._-]+$/;
// Exported (Story 40.4) so hammoc_snippet_read derives promptCount with the SAME split
// regex this resolver uses — a mirror copy would drift. Behavior unchanged.
export const SEPARATOR_RE = /^\s*---\s*$/m;
const CONTEXT_RE = /\n---context(?:\n|$)/;
// A `%name%` reference inside a snippet body pulls in that snippet's body (RU-11.2 v2 #22).
const NESTED_REF_RE = /%([a-zA-Z0-9._-]+)%/g;
// How many levels of `%name%` may sit below the invoked snippet.
export const MAX_NESTING_DEPTH = 8;
// Ceiling on a body once its nested references are expanded.
const MAX_EXPANDED_SIZE = MAX_FILE_SIZE * 10;

export class SnippetError extends Error {
  constructor(
    public code: 'NOT_FOUND' | 'PARSE_ERROR' | 'SIZE_EXCEEDED',
    message: string,
    public snippetName: string = '',
  ) {
    super(message);
    this.name = 'SnippetError';
  }
}

/** Check if a string is a snippet reference (starts with % after trimming) */
export function isSnippetRef(text: string): boolean {
  return parseSnippetRef(text) !== null;
}

/**
 * Tokenize a string with support for double-quoted args and backslash escaping.
 * - Outside quotes: whitespace splits tokens
 * - Inside quotes: \" → literal ", \\ → literal \, other \X → literal \X (lenient)
 * - Unclosed quote: rest of string becomes part of the token (lenient)
 */
function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inQuotes = false;
  let hasQuoted = false; // tracks whether current token contains a quoted segment
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (inQuotes) {
      if (ch === '\\' && (input[i + 1] === '"' || input[i + 1] === '\\')) {
        // Only \" and \\ are escapes — any other backslash is kept, so a quoted
        // Windows path like "C:\repo\my project" survives (RU-03.3 v2 #6).
        current += input[i + 1];
        i += 2;
      } else if (ch === '"') {
        inQuotes = false;
        i++;
      } else {
        current += ch;
        i++;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
        hasQuoted = true;
        i++;
      } else if (/\s/.test(ch)) {
        if (current.length > 0 || hasQuoted) {
          tokens.push(current);
          current = '';
          hasQuoted = false;
        }
        i++;
      } else {
        current += ch;
        i++;
      }
    }
  }

  if (current.length > 0 || hasQuoted) {
    tokens.push(current);
  }

  return tokens;
}

/**
 * Parse a %snippet reference: "%commit_and_done story-3 PASSED"
 * → { name: "commit_and_done", args: ["story-3", "PASSED"] }
 * Supports quoted args: '%fix "multi word" arg2'
 * → { name: "fix", args: ["multi word", "arg2"] }
 */
export function parseSnippetRef(text: string): { name: string; args: string[] } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('%')) return null;

  const tokens = tokenize(trimmed.slice(1));
  if (tokens.length === 0) return null;

  const name = tokens[0];
  if (!NAME_RE.test(name)) return null;

  return { name, args: tokens.slice(1) };
}

/**
 * Try to resolve a snippet file from a directory. Returns { content } or null (not found).
 * Throws SnippetError for non-NOT_FOUND errors (e.g., SIZE_EXCEEDED).
 */
async function tryResolveFromDir(
  snippetsDir: string,
  name: string,
): Promise<{ content: string } | null> {
  const resolvedPath = path.resolve(snippetsDir, name);

  // Ensure resolved path is within snippets directory
  if (!resolvedPath.startsWith(snippetsDir + path.sep) && resolvedPath !== snippetsDir) {
    throw new SnippetError('PARSE_ERROR', `Invalid snippet name: ${name}`, name);
  }

  for (const candidate of [resolvedPath, resolvedPath + '.md']) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) {
        // The string check above cannot see a symbolic link: stat/readFile follow
        // it, so a link planted in the directory would read an outside file
        // (RU-03.3 v2 #19).
        if (await realPathEscapes(candidate, snippetsDir)) {
          throw new SnippetError('PARSE_ERROR', `Snippet file resolves outside the snippets directory: ${name}`, name);
        }
        if (stat.size > MAX_FILE_SIZE) {
          throw new SnippetError('SIZE_EXCEEDED', `Snippet file exceeds 100KB limit: ${name}`, name);
        }
        const content = await fs.readFile(candidate, 'utf-8');
        return { content };
      }
    } catch (err) {
      if (err instanceof SnippetError) throw err;
      if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
  }

  return null;
}

/** Look a snippet up by name: project custom → global custom → bundled standard
 * (no project → global custom → bundled standard). */
async function findSnippet(
  name: string,
  projectPath: string | undefined,
  bundledDir: string,
): Promise<{ content: string } | null> {
  return (projectPath !== undefined ? await tryResolveFromDir(path.resolve(projectPath, SNIPPETS_DIR), name) : null)
    ?? (await tryResolveFromDir(path.resolve(os.homedir(), SNIPPETS_DIR), name))
    ?? (await tryResolveFromDir(bundledDir, name));
}

interface ExpandedBody {
  text: string;
  /** Levels of nested references below this body (0 = none expanded). */
  height: number;
}

const chainText = (chain: string[]): string => chain.map((n) => `%${n}%`).join(' → ');

/**
 * Replace every `%name%` in `content` with that snippet's body, expanded the same way
 * and looked up with the same precedence as the invocation. `chain` is the path of
 * snippet names that led here; a reference back into it is a cycle and fails instead
 * of looping. A `%name%` that names no snippet (or the reserved `.` / `..`) stays as
 * typed — a body may hold text like `10%-20%`. `memo` keeps each name's expansion for
 * this resolve, so a body that references one snippet many times reads and expands it
 * once: an expansion does not depend on where it is reached from (a cycle through it
 * would already have failed the first time).
 */
async function expandNestedRefs(
  content: string,
  chain: string[],
  lookup: (name: string) => Promise<{ content: string } | null>,
  memo: Map<string, ExpandedBody | null>,
): Promise<ExpandedBody> {
  const root = chain[0];
  const tooLarge = () => new SnippetError(
    'PARSE_ERROR',
    `Snippet %${root}% exceeds ${MAX_EXPANDED_SIZE / 1024}KB once nested references are expanded`,
    root,
  );
  let text = '';
  let height = 0;
  let last = 0;
  for (const m of content.matchAll(NESTED_REF_RE)) {
    const ref = m[1];
    if (ref === '.' || ref === '..') continue;
    if (chain.includes(ref)) {
      throw new SnippetError('PARSE_ERROR', `Snippet reference cycle: ${chainText([...chain, ref])}`, root);
    }
    let child = memo.get(ref);
    if (child === undefined) {
      const file = await lookup(ref);
      if (file && chain.length > MAX_NESTING_DEPTH) {
        throw new SnippetError(
          'PARSE_ERROR',
          `Snippet references nest deeper than ${MAX_NESTING_DEPTH} levels: ${chainText([...chain, ref])}`,
          root,
        );
      }
      child = file ? await expandNestedRefs(file.content, [...chain, ref], lookup, memo) : null;
      memo.set(ref, child);
    }
    if (!child) continue;
    // A memoized expansion first reached higher up may sit too deep from here.
    if (chain.length + child.height > MAX_NESTING_DEPTH) {
      throw new SnippetError(
        'PARSE_ERROR',
        `Snippet references nest deeper than ${MAX_NESTING_DEPTH} levels: ${chainText([...chain, ref])} → …`,
        root,
      );
    }
    text += content.slice(last, m.index) + child.text;
    last = m.index! + m[0].length;
    height = Math.max(height, child.height + 1);
    if (text.length > MAX_EXPANDED_SIZE) throw tooLarge();
  }
  text += content.slice(last);
  if (text.length > MAX_EXPANDED_SIZE) throw tooLarge();
  return { text, height };
}

/**
 * The body snippet `name` sends once its nested `%name%` references are expanded —
 * what {@link resolveSnippet} splits and fills — for a reader that reports on a body
 * without invoking it (hammoc_snippet_read's argument schema). Fails like the
 * invocation does (cycle, depth, size). Without a project, lookups skip that scope.
 */
export async function expandSnippetBody(
  name: string,
  content: string,
  projectPath: string | undefined,
  bundledDir: string = BUNDLED_SNIPPETS_DIR,
): Promise<string> {
  const lookup = (n: string) => findSnippet(n, projectPath, bundledDir);
  return (await expandNestedRefs(content, [name], lookup, new Map())).text;
}

/**
 * Resolve a snippet reference to an array of prompt strings.
 * Resolution order: {projectPath}/.hammoc/snippets/ → ~/.hammoc/snippets/ → bundled standard snippets.
 * Expands nested %name% references in the body (same order), then substitutes
 * {arg1}, {arg2}, {context} and splits by --- separator.
 */
export async function resolveSnippet(
  text: string,
  projectPath: string,
  bundledDir: string = BUNDLED_SNIPPETS_DIR,
): Promise<string[]> {
  // Extract context block from invocation text (before parsing snippet ref)
  let snippetLine = text;
  let contextContent: string | null = null;
  const contextMatch = text.match(CONTEXT_RE);
  if (contextMatch && contextMatch.index !== undefined) {
    snippetLine = text.slice(0, contextMatch.index);
    contextContent = text.slice(contextMatch.index + contextMatch[0].length);
  }

  const parsed = parseSnippetRef(snippetLine);
  if (!parsed) {
    throw new SnippetError('PARSE_ERROR', 'Invalid snippet reference');
  }

  const { name, args } = parsed;

  // Path traversal prevention. NAME_RE already rules out separators, so only a
  // whole-name `.` / `..` could leave the directory — the same rule as the
  // management side (snippetPaths.validateSnippetName), so a name like
  // `release..notes` that the snippet screen saves also runs (RU-10.2.2 v2 #7).
  if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    throw new SnippetError('PARSE_ERROR', `Invalid snippet name: ${name}`, name);
  }

  const lookup = (n: string) => findSnippet(n, projectPath, bundledDir);
  const result = await lookup(name);

  if (!result) {
    throw new SnippetError('NOT_FOUND', `Snippet file not found: ${name}`, name);
  }

  // Nested references are expanded before splitting and filling: an included body's
  // `---` lines split prompts like the invoked body's own, and its {argN}/{context}
  // take this invocation's values. Arguments and context are filled afterwards, so a
  // `%name%` typed in them is never expanded.
  const body = await expandSnippetBody(name, result.content, projectPath, bundledDir);

  // Split the snippet file by --- separator lines FIRST, then fill every
  // placeholder in one pass with a function replacer (RU-03.3 v2 #1·#7):
  // - a function's return value is inserted verbatim — a string replacement
  //   would read `$$`, `$&`, `` $` `` and `$'` in the user's text as patterns;
  // - one pass never rescans inserted text, so an argument holding `{arg2}` or
  //   `{context}` stays as typed;
  // - splitting before filling keeps a `---` line inside an argument or the
  //   context from making extra prompts.
  // {arg1}, {arg2}, … are 1-indexed; a placeholder with no value stays literal.
  const fill = (template: string): string =>
    template.replace(/\{(arg([1-9]\d*)|context)\}/g, (match, _key: string, argIndex: string | undefined) => {
      if (argIndex === undefined) return contextContent ?? match;
      const value = args[Number(argIndex) - 1];
      return value ?? match;
    });

  const prompts = body
    .split(SEPARATOR_RE)
    .map((p) => p.trim())
    .filter(Boolean)
    .map(fill)
    .filter((p) => p.trim().length > 0);

  if (prompts.length === 0) {
    throw new SnippetError('PARSE_ERROR', `Snippet resolved to empty content: ${name}`, name);
  }

  return prompts;
}

const PREVIEW_READ_BYTES = 4096;

/** The first `maxBytes` of a file as UTF-8 (a character cut at the end is dropped). */
async function readHead(filePath: string, maxBytes: number): Promise<string> {
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return new TextDecoder('utf-8').decode(buffer.subarray(0, bytesRead), { stream: true });
  } finally {
    await handle.close();
  }
}

/**
 * Scan a directory for snippet files and return SnippetItem entries.
 * Returns empty array if the directory does not exist.
 */
async function scanSnippetDir(
  dir: string,
  source: SnippetItem['source'],
): Promise<SnippetItem[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const items: SnippetItem[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const rawName = entry.name;
    const name = rawName.endsWith('.md') ? rawName.slice(0, -3) : rawName;
    if (!NAME_RE.test(name)) continue;

    // Read first non-empty line as preview — from a bounded head of the file, not
    // the whole file: a list scan runs on every palette open and nothing caps
    // what sits in a snippet directory (RU-03.3 v2 #18).
    let preview: string | undefined;
    try {
      const content = await readHead(path.join(dir, rawName), PREVIEW_READ_BYTES);
      const firstLine = content.split('\n').find((l) => l.trim().length > 0);
      if (firstLine) {
        preview = firstLine.trim().slice(0, 80);
      }
    } catch {
      // Skip unreadable files
    }

    items.push({ name, preview, source });
  }
  return items;
}

/**
 * List all available snippets across project, global, and bundled directories.
 * Project snippets override global, which override bundled (by name).
 */
export async function listSnippets(
  projectPath: string,
  bundledDir: string = BUNDLED_SNIPPETS_DIR,
): Promise<SnippetItem[]> {
  const [projectItems, globalItems, bundledItems] = await Promise.all([
    scanSnippetDir(path.resolve(projectPath, SNIPPETS_DIR), 'project'),
    scanSnippetDir(path.resolve(os.homedir(), SNIPPETS_DIR), 'global'),
    scanSnippetDir(bundledDir, 'bundled'),
  ]);

  // Deduplicate: project > global > bundled
  const seen = new Set<string>();
  const result: SnippetItem[] = [];

  for (const item of [...projectItems, ...globalItems, ...bundledItems]) {
    if (!seen.has(item.name)) {
      seen.add(item.name);
      result.push(item);
    }
  }

  return result.sort((a, b) => a.name.localeCompare(b.name));
}
