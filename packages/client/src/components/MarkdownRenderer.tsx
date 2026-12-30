/**
 * MarkdownRenderer - Renders markdown content with syntax highlighting
 * Story 4.4: Markdown Rendering - Task 3
 * Story 4.5: Real-time Streaming - Task 4 (streaming optimization)
 *
 * Features:
 * - GitHub Flavored Markdown support
 * - Syntax-highlighted code blocks
 * - Styled inline code
 * - Links open in new tabs
 * - Responsive tables
 * - XSS protection (built into react-markdown)
 * - Throttled rendering during streaming (50ms leading+trailing)
 * - Incomplete code block handling during streaming
 */

import { memo, useMemo, useCallback, useState, useEffect } from 'react';
import { toast } from 'sonner';
import type { ImgHTMLAttributes } from 'react';
import { useTranslation } from 'react-i18next';
import { ImageOff } from 'lucide-react';
import ReactMarkdown, { Components, defaultUrlTransform } from 'react-markdown';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import { CodeBlock } from './CodeBlock';
import { useThrottle } from '../hooks/useThrottle';
import { useMessageStore } from '../stores/messageStore';
import { openLinkTarget } from '../utils/fileOpenUtils';
import { usePreferencesStore } from '../stores/preferencesStore';
import { askSecurityOverride } from '../stores/securityOverrideStore';

/**
 * Check if a URL is an external link (not a relative file path).
 * External: http(s), mailto, tel, ftp, data, javascript, blob, ws(s) protocols, protocol-relative, anchors
 * Non-external: relative paths like "src/app.ts", "./README.md", "docs/guide.md"
 */
function isExternalUrl(href: string): boolean {
  // `//host/x` is a network share path here, not a protocol-relative web URL — a chat
  // links files, and such a link opens nothing useful in a new tab (Story BS-48).
  return /^(?:https?|mailto|tel|ftp|data|javascript|blob|wss?):/i.test(href)
    || href.startsWith('#');
}

/**
 * A Windows folder link ending in a backslash — `[x](src\utils\)`, `[x](<D:\a b\>)` —
 * would not parse: markdown reads `\)` / `\>` as an escaped closer, so the link never
 * ends and shows as text. Such a trailing backslash is doubled (an escaped backslash,
 * which the link keeps as one) outside code, so the link stays a link (Story BS-48).
 * Code is left as written: fenced blocks (``` or ~~~, three or more, closed by a fence of
 * the same character at least as long), indented blocks (four spaces or a tab after a
 * blank line), and inline code (a backtick run closed by a run of the same length, across
 * lines within a paragraph).
 */
function keepTrailingBackslashInLinks(markdown: string): string {
  // Empty content (a card with no text yet) passes through, as the parser takes it.
  if (!markdown || (!markdown.includes('\\)') && !markdown.includes('\\>'))) return markdown;
  const odd = (run: string) => run.length % 2 === 1;
  const fixLinks = (text: string) => text
    .replace(/\]\(([^()\s<>]*?)(\\+)\)/g, (m, pre: string, run: string) => (odd(run) ? `](${pre}${run}\\)` : m))
    .replace(/\]\(<([^<>\n]*?)(\\+)>\)/g, (m, pre: string, run: string) => (odd(run) ? `](<${pre}${run}\\>)` : m));
  /** Prose with its inline code spans kept as they are. */
  const fixProse = (text: string) => {
    let out = '';
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf('`', i);
      if (open < 0) break;
      let runEnd = open;
      while (text[runEnd] === '`') runEnd++;
      const run = runEnd - open;
      // The closing run: the same number of backticks, not part of a longer run.
      let close = -1;
      for (let j = text.indexOf('`', runEnd); j >= 0; j = text.indexOf('`', j)) {
        let k = j;
        while (text[k] === '`') k++;
        if (k - j === run) { close = j; break; }
        j = k;
      }
      if (close < 0) { out += fixLinks(text.slice(i, runEnd)); i = runEnd; continue; }
      out += fixLinks(text.slice(i, open)) + text.slice(open, close + run);
      i = close + run;
    }
    return out + fixLinks(text.slice(i));
  };

  const lines = markdown.split('\n');
  const out: string[] = [];
  let prose: string[] = [];
  const flush = () => {
    if (prose.length) out.push(fixProse(prose.join('\n')));
    prose = [];
  };
  let fence: { char: string; length: number } | null = null;
  let previousBlank = true;
  let inIndented = false;
  for (const line of lines) {
    if (fence) {
      out.push(line);
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open) {
      flush();
      out.push(line);
      fence = { char: open[1][0], length: open[1].length };
      previousBlank = false;
      inIndented = false;
      continue;
    }
    const blank = line.trim() === '';
    if (!blank && /^( {4}|\t)/.test(line) && (previousBlank || inIndented)) {
      flush();
      out.push(line);
      inIndented = true;
      previousBlank = false;
      continue;
    }
    if (inIndented && blank) {
      out.push(line);
      previousBlank = true;
      continue;
    }
    inIndented = false;
    prose.push(line);
    previousBlank = blank;
  }
  flush();
  return out.join('\n');
}

/**
 * A `file:` URL as the path it names (Story BS-48): `file:///D:/x` → `D:/x`,
 * `file:///home/x` and `file://localhost/home/x` → `/home/x`, `file://host/share/x` →
 * `//host/share/x` (a network share). Anything else is returned as is.
 */
function fileUrlToPath(href: string): string {
  const m = href.match(/^file:\/\/([^/]*)(\/.*)?$/i);
  if (!m) return href;
  const [, host, rest = '/'] = m;
  if (host && host.toLowerCase() !== 'localhost') return `//${host}${rest}`;
  return /^\/[A-Za-z]:/.test(rest) ? rest.slice(1) : rest;
}

/**
 * Strip the URI-style leading slash Codex puts before Windows drive letters
 * in file links (/D:/repo/... → D:/repo/...). Plain Unix absolute paths
 * (/tmp/x.log) don't match and pass through untouched.
 */
function stripWindowsDriveSlash(path: string): string {
  return /^\/[A-Za-z]:[/\\]/.test(path) ? path.slice(1) : path;
}

/**
 * Codex also writes bare drive paths (D:/repo/...). Both URL filters — the
 * sanitizer's protocol allow-list and react-markdown's urlTransform — read the
 * drive letter as a URL scheme and drop the URL, leaving a link that opens
 * nothing. No real scheme is a single letter, so admitting single-letter
 * "schemes" lets drive paths through and nothing else.
 */
// Either separator: `D:\repo\x` arrives with its backslashes percent-encoded (`D:%5Crepo`).
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:(?:\/|\\|%5C)/i;
const FILE_URL = /^file:\/\//i;
const DRIVE_LETTERS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'];
const sanitizeSchema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    // `file:` links name local files (Story BS-48); the click opens them in Hammoc.
    href: [...(defaultSchema.protocols?.href ?? []), ...DRIVE_LETTERS, 'file'],
    src: [...(defaultSchema.protocols?.src ?? []), ...DRIVE_LETTERS],
  },
};

/**
 * Encode `#` in Hammoc session URLs so the browser doesn't treat it as a fragment.
 * e.g. http://host/project/slug/session/file_#01.md → ...file_%2301.md
 * Windows drive paths pass through untouched (see WINDOWS_DRIVE_PATH).
 */
function urlTransform(url: string): string {
  const sessionMatch = url.match(/^(https?:\/\/[^/]+\/project\/[^/]+\/session\/)(.+)$/);
  if (sessionMatch) {
    return sessionMatch[1] + sessionMatch[2].replace(/#/g, '%23');
  }
  if (WINDOWS_DRIVE_PATH.test(url) || FILE_URL.test(url)) return url;
  return defaultUrlTransform(url);
}

/** An absolute path — a drive path (D:/x, D:\x) or a rooted one (/home/x) — names its file on its own. */
function isAbsolutePath(path: string): boolean {
  // `~`, `~/x`: the server's home folder (Story BS-48) — never under a document's folder.
  return /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('/') || path.startsWith('\\') || /^~([/\\]|$)/.test(path);
}

/** The root an absolute base folder starts from — a drive (D:/), a UNC share (//) or `/` — or '' for a relative one. */
function pathRoot(path: string): string {
  if (/^[A-Za-z]:[/\\]/.test(path)) return path.slice(0, 2) + '/';
  if (/^[/\\]{2}/.test(path)) return '//';
  if (/^[/\\]/.test(path)) return '/';
  return '';
}

/**
 * Resolve a relative path against a base directory, normalizing `.` and `..` segments
 * and `\` separators. The base folder's root is kept, so a document opened by its
 * absolute path resolves to absolute paths. An absolute path is returned as is.
 */
function resolvePath(basePath: string, relative: string): string {
  if (!basePath || isAbsolutePath(relative)) return relative;
  const root = pathRoot(basePath);
  const parts = (basePath.slice(root.length) + '/' + relative).split(/[/\\]/);
  const resolved: string[] = [];
  for (const p of parts) {
    if (p === '.' || p === '') continue;
    if (p === '..') {
      // Climbing above a relative base keeps the step (`docs` + `../../x` → `../x`, which the
      // server resolves from the project root); an absolute base stops at its root.
      if (resolved.length > 0 && resolved[resolved.length - 1] !== '..') resolved.pop();
      else if (!root) resolved.push('..');
      continue;
    }
    resolved.push(p);
  }
  return root + resolved.join('/');
}

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

/**
 * A run this long with no space is a path, URL or hash, not a word: it would set its table
 * cell's minimum width and take the row. Such a run alone may wrap anywhere; words and
 * identifiers stay whole and an overfull table scrolls (RU-03.2.3 v2 #17, verify7 new-A).
 */
const LONG_TOKEN = /(\S{30,})/;

function foldLongTokens(node: HastNode, inCell: boolean): void {
  // A code block's text is read whole by CodeBlock — leave it alone.
  if (!node.children || node.tagName === 'pre') return;
  const cell = inCell || node.tagName === 'td' || node.tagName === 'th';
  node.children = node.children.flatMap((child): HastNode[] => {
    if (!cell || child.type !== 'text' || !child.value || !LONG_TOKEN.test(child.value)) {
      foldLongTokens(child, cell);
      return [child];
    }
    return child.value.split(LONG_TOKEN).filter(Boolean).map((part) =>
      LONG_TOKEN.test(part)
        ? { type: 'element', tagName: 'span', properties: { className: ['wrap-anywhere'] }, children: [{ type: 'text', value: part }] }
        : { type: 'text', value: part },
    );
  });
}

/** Runs after the sanitizer, which would strip the span's class. */
function rehypeFoldLongTokensInCells() {
  return (tree: HastNode) => foldLongTokens(tree, false);
}

/**
 * Every HTML element name, current and obsolete. A tag-shaped run that names none of them —
 * `<Component>`, `<project>/docs`, `<my-widget>` — is a placeholder someone wrote, not markup:
 * parsed as an element it is unknown to the sanitizer, which drops the tag and its letters
 * with it (RU-03.2.3 verify12 new-A). A real element outside the allow-list (`<u>`, `<iframe>`)
 * is markup and keeps going through the sanitizer.
 */
const HTML_ELEMENTS = new Set((
  'a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption '
  + 'cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed fieldset '
  + 'figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe img input '
  + 'ins kbd label legend li link main map mark math menu meta meter nav noscript object ol optgroup '
  + 'option output p param picture pre progress q rp rt ruby s samp script search section select '
  + 'slot small source span strong style sub summary sup svg table tbody td template textarea tfoot '
  + 'th thead time title tr track u ul var video wbr '
  + 'acronym applet basefont bgsound big blink center dir font frame frameset image isindex keygen '
  + 'listing marquee menuitem multicol nextid nobr noembed noframes plaintext rb rtc spacer strike tt xmp'
).split(' '));
const TAG_START = /<(\/?)([A-Za-z][A-Za-z0-9-]*)(?=[\s/>])/g;
/**
 * A capital followed by lowercase letters — `<Link>`, `<Script>`, `<DataGrid>` — is a component's
 * name even where an element shares it: HTML in Markdown is written in lowercase (or, in old
 * documents, all caps). Parsed as `<script>` it took the rest of the text (RU-03.2.3 verify13 new-A).
 */
const COMPONENT_NAME = /^[A-Z](?=.*[a-z])/;
/**
 * SVG and MathML children (`<path>`, `<mi>`) are markup inside their parent element. HTML parsing
 * leaves that element at one of these start tags (or `</p>`, `</br>`), or at the end of the element
 * that holds it.
 */
const FOREIGN_ROOTS = new Set(['svg', 'math']);
const FOREIGN_BREAKOUT = new Set((
  'b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li '
  + 'listing menu meta nobr ol p pre ruby s small span strike strong sub sup table tt u ul var'
).split(' '));

/**
 * After one of these start tags the HTML tokenizer reads everything as letters, without decoding
 * `&lt;`, until the matching end tag — across every later raw node of the message. Nothing ends
 * `<plaintext>`.
 */
const RAW_TEXT = new Set(['style', 'script', 'iframe', 'xmp', 'noembed', 'noframes', 'plaintext']);

type EscapeState = { raws: HastNode[]; rawText: string | null };

function collectRaw(node: HastNode, raws: HastNode[]): HastNode[] {
  for (const child of node.children ?? []) {
    if (child.type === 'raw') raws.push(child);
    else collectRaw(child, raws);
  }
  return raws;
}

/** Whether `text`, which follows a `<name` start tag, holds the end tag that closes it. */
function closesIn(name: string, text: string, nests: boolean): boolean {
  let depth = 1;
  for (const m of text.matchAll(TAG_START)) {
    if (m[2].toLowerCase() !== name) continue;
    if (m[1]) depth--;
    else if (nests && !isSelfClosing(text, m.index)) depth++;
    if (depth === 0) return true;
  }
  return false;
}

/**
 * Inline HTML comes one tag per raw node and an HTML block ends at a blank line, so the svg that
 * holds a `<path>` may be in an earlier raw node: the foreign-content depth runs across a parent's
 * children in document order (RU-03.2.3 verify13 new-D).
 *
 * Markup that opens an svg, a raw text element or a template closes it; one that never closes is
 * named in passing — "an inline <svg> or the <Logo> component" — and read as markup it took the
 * text after it (RU-03.2.3 verify14 new-E, new-F). Such a start tag is text too.
 */
function escapeNonElementTags(node: HastNode, state: EscapeState): void {
  let foreignDepth = 0;
  const children = node.children ?? [];
  children.forEach((child, index) => {
    if (child.type === 'raw' && child.value) {
      const raw = child.value;
      const after = (offset: number, rest: HastNode[]) =>
        raw.slice(offset) + rest.filter((n) => n.type === 'raw').map((n) => n.value).join('');
      child.value = raw.replace(TAG_START, (tag, slash: string, name: string, offset: number) => {
        const lower = name.toLowerCase();
        if (state.rawText) {
          // The tokenizer reads these as letters: an escaped `&lt;` would show as is.
          if (slash && lower === state.rawText) state.rawText = null;
          return tag;
        }
        if (foreignDepth > 0) {
          const breaksOut = slash ? lower === 'p' || lower === 'br' : FOREIGN_BREAKOUT.has(lower);
          if (!breaksOut) {
            if (FOREIGN_ROOTS.has(lower)) foreignDepth += slash ? -1 : isSelfClosing(raw, offset) ? 0 : 1;
            return tag;
          }
          foreignDepth = 0;
        }
        const text = `&lt;${slash}${name}`;
        if (COMPONENT_NAME.test(name) || !HTML_ELEMENTS.has(lower)) return text;
        if (slash) return tag;
        const rest = offset + tag.length;
        if (FOREIGN_ROOTS.has(lower) && !isSelfClosing(raw, offset)) {
          // Foreign content ends with the element that holds it.
          if (!closesIn(lower, after(rest, children.slice(index + 1)), true)) return text;
          foreignDepth = 1;
        } else if (RAW_TEXT.has(lower)) {
          const later = state.raws.slice(state.raws.indexOf(child) + 1);
          if (lower === 'plaintext' || !closesIn(lower, after(rest, later), false)) return text;
          state.rawText = lower;
        } else if (lower === 'template') {
          const later = state.raws.slice(state.raws.indexOf(child) + 1);
          if (!closesIn(lower, after(rest, later), true)) return text;
        }
        return tag;
      });
    } else {
      if (foreignDepth > 0 && child.type === 'element' && FOREIGN_BREAKOUT.has(child.tagName ?? '')) foreignDepth = 0;
      // Inside foreign content, a Markdown element's children stay foreign until it ends.
      if (foreignDepth === 0) escapeNonElementTags(child, state);
    }
  });
}

function isSelfClosing(raw: string, tagOffset: number): boolean {
  const end = raw.indexOf('>', tagOffset);
  return end > 0 && raw[end - 1] === '/';
}

/** Runs before rehype-raw parses the raw HTML into elements. */
function rehypeKeepPlaceholderTags() {
  return (tree: HastNode) => escapeNonElementTags(tree, { raws: collectRaw(tree, []), rawText: null });
}

type MdastNode = { type: string; value?: string; children?: MdastNode[] };

function splitSoftBreaks(node: MdastNode): void {
  if (!node.children) return;
  node.children = node.children.flatMap((child): MdastNode[] => {
    if (child.type !== 'text' || !child.value?.includes('\n')) {
      splitSoftBreaks(child);
      return [child];
    }
    return child.value.split('\n').flatMap((part, i): MdastNode[] => [
      ...(i > 0 ? [{ type: 'break' }] : []),
      ...(part ? [{ type: 'text', value: part }] : []),
    ]);
  });
}

/**
 * A soft line break inside a paragraph or list item becomes a line break. Only the phrasing
 * text carries one, so the newlines between blocks (a nested list, a loose list's paragraphs)
 * stay collapsible — CSS `pre-wrap` kept those too and drew them as blank lines
 * (RU-03.2.3 verify12 new-B).
 */
function remarkSoftBreaks() {
  return (tree: MdastNode) => splitSoftBreaks(tree);
}

/**
 * One Markdown image. An image that cannot load — an external address the app's CSP
 * blocks, or a project path the server cannot serve — turns into a small inline
 * broken-image marker with its alt text, like a failed chat attachment does, instead
 * of a bare alt string or nothing at all (RU-03.2.3 v2 #25). The failure is tied to
 * the address it happened on, so the same slot showing a new address tries again.
 */
function MarkdownImage({
  src,
  alt,
  imgProps,
  projectSlug,
}: {
  src?: string;
  alt?: string;
  imgProps: ImgHTMLAttributes<HTMLImageElement>;
  projectSlug?: string | null;
}) {
  const { t } = useTranslation('chat');
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  // BS-49: an external image the app's CSP blocks may be shown through the server's relay,
  // after a warning — only with the security-override switch on. The relay answers only this
  // screen's own request (a header an `<img>` elsewhere cannot send), so the image is fetched
  // here and shown from a local object URL.
  const overrideOn = usePreferencesStore((s) => s.preferences.securityOverrideEnabled !== false);
  const [relayed, setRelayed] = useState<{ for: string; url: string } | null>(null);
  useEffect(() => () => { if (relayed) URL.revokeObjectURL(relayed.url); }, [relayed]);
  const relayedSrc = relayed && relayed.for === src ? relayed.url : null;
  const shownSrc = relayedSrc ?? src;
  const relay = async (address: string) => {
    if (!projectSlug || !(await askSecurityOverride('externalImage', address))) return;
    try {
      const res = await fetch(`/api/projects/${projectSlug}/external-image?url=${encodeURIComponent(address)}`, {
        headers: { 'X-Hammoc-Relay': '1' },
        credentials: 'same-origin',
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
        throw new Error(body?.error?.message ?? t('messageBubble.imageLoadFailed'));
      }
      setRelayed({ for: address, url: URL.createObjectURL(await res.blob()) });
    } catch (err) {
      toast.error((err as Error).message || t('messageBubble.imageLoadFailed'));
    }
  };
  if (shownSrc !== undefined && failedSrc === shownSrc) {
    const reason = t('messageBubble.imageLoadFailed');
    const canRelay = overrideOn && !relayedSrc && !!projectSlug && !!src && /^https?:\/\//i.test(src);
    return (
      <span className="[overflow-wrap:anywhere]">
        <span
          role="img"
          aria-label={alt ? `${alt} — ${reason}` : reason}
          title={reason}
          className="text-gray-500 dark:text-gray-400"
          data-testid="markdown-image-failed"
        >
          <ImageOff size="1em" aria-hidden="true" className="inline-block align-[-0.125em] mr-1" />
          {alt || reason}
        </span>
        {canRelay && (
          <button
            type="button"
            className="ml-2 text-xs text-red-600 dark:text-red-400 hover:underline"
            data-testid="markdown-image-relay"
            onClick={() => { void relay(src); }}
          >
            {t('markdown.showExternalImage')}
          </button>
        )}
      </span>
    );
  }
  return (
    <img
      src={shownSrc}
      alt={alt ?? ''}
      className="max-w-full h-auto rounded"
      {...imgProps}
      onError={() => { if (shownSrc !== undefined) setFailedSrc(shownSrc); }}
    />
  );
}

interface MarkdownRendererProps {
  /** Markdown content to render */
  content: string;
  /** Whether the content is currently streaming */
  isStreaming?: boolean;
  /** Callback when code block is copied */
  onCodeCopy?: (code: string) => void;
  /** Project slug for resolving relative image paths via /fs/raw */
  projectSlug?: string | null;
  /** Base directory of the source file (for relative path resolution) */
  basePath?: string;
  /** Show every line break inside a paragraph or list item, not only Markdown's hard breaks */
  keepLineBreaks?: boolean;
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  isStreaming = false,
  onCodeCopy,
  projectSlug: propProjectSlug,
  basePath = '',
  keepLineBreaks = false,
}: MarkdownRendererProps) {
  const { t } = useTranslation('chat');
  // Throttle content during streaming (~20fps), immediate when complete.
  // Throttle (leading + trailing) renders the first change instantly, then
  // coalesces updates for 50ms — unlike debounce which never fires during
  // continuous input and causes "burst rendering".
  const throttledContent = useThrottle(content, isStreaming ? 50 : 0);

  // Process content for incomplete code blocks during streaming
  const processedContent = useMemo(() => {
    if (!isStreaming) return keepTrailingBackslashInLinks(throttledContent);

    // Check for unclosed code blocks
    const codeBlockPattern = /```/g;
    const matches = throttledContent.match(codeBlockPattern) || [];

    // If odd number of ```, add closing ```
    if (matches.length % 2 !== 0) {
      return keepTrailingBackslashInLinks(throttledContent + '\n```');
    }

    return keepTrailingBackslashInLinks(throttledContent);
  }, [throttledContent, isStreaming]);

  // Memoize components object to prevent unnecessary re-renders
  const components = useMemo<Components>(
    () => ({
      // Code block or inline code
      code({ className, children, ...props }) {
        const match = /language-(\w+)/.exec(className || '');
        const language = match ? match[1] : undefined;
        const codeString = String(children).replace(/\n$/, '');

        // Determine if this is a code block or inline code
        // Code block: has language class OR contains newlines
        const hasLanguage = Boolean(className);
        const hasNewline = String(children).includes('\n');
        const isCodeBlock = hasLanguage || hasNewline;

        if (!isCodeBlock) {
          // Inline code
          return (
            <code
              className="bg-gray-100 dark:bg-surface-subtle px-1.5 py-0.5 rounded text-sm font-mono"
              {...props}
            >
              {children}
            </code>
          );
        }

        // Code block
        return <CodeBlock code={codeString} language={language} onCopy={onCodeCopy} />;
      },

      // Pre tag - CodeBlock handles its own wrapper
      pre({ children }) {
        return <>{children}</>;
      },

      // Links - file links open in editor, external links in new tab
      a({ href, children, ...props }) {
        // File link: relative path (not external URL)
        if (href && !isExternalUrl(href)) {
          // remark-rehype percent-encodes non-ASCII chars in href (e.g. 차→%EC%B0%A8).
          // Decode first to get the raw file path so fileSystemApi doesn't double-encode.
          let decoded: string;
          try { decoded = decodeURIComponent(href); } catch { decoded = href; }
          decoded = fileUrlToPath(decoded);
          // Markdown reads `\\server\share` as an escaped backslash and leaves one: a
          // link opening with a single backslash is that network share (Story BS-48).
          if (/^\\(?!\\)/.test(decoded)) decoded = `\\${decoded}`;
          // Parse line-number fragment: #L42 or #L42-L51 (only at end of href).
          // Plain '#' in filenames (e.g. "report_#03.md") must not be treated as a fragment.
          const fragmentMatch = decoded.match(/#(L\d+(?:-L\d+)?)$/);
          let filePath = fragmentMatch ? decoded.slice(0, decoded.lastIndexOf('#')) : decoded;
          let targetLine: number | undefined;
          if (fragmentMatch) {
            const lineMatch = fragmentMatch[1].match(/^L(\d+)/);
            if (lineMatch) targetLine = parseInt(lineMatch[1], 10);
          }
          // Codex link shapes: URI-style /D:/repo/... and a colon line suffix
          // (file.ts:300 or file.ts:300:5) instead of the #L42 fragment.
          filePath = stripWindowsDriveSlash(filePath);
          if (targetLine === undefined) {
            const colonLine = filePath.match(/:(\d+)(?::\d+)?$/);
            if (colonLine) {
              filePath = filePath.slice(0, colonLine.index);
              targetLine = parseInt(colonLine[1], 10);
            }
          }

          return (
            <a
              href={href}
              onClick={(e) => {
                e.preventDefault();
                // The renderer's own project and base folder, as the images resolve —
                // a preview of another project's text, or of a nested document, links
                // into that project and relative to that document.
                const projectSlug = propProjectSlug ?? useMessageStore.getState().currentProjectSlug;
                if (!projectSlug) return;
                // A trailing slash marks a folder link; resolving against a base folder drops it.
                const resolved = resolvePath(basePath, filePath);
                const target = /[\\/]$/.test(filePath) && !/[\\/]$/.test(resolved) ? `${resolved}/` : resolved;
                void openLinkTarget(projectSlug, target, targetLine);
              }}
              className="text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
              title={t('markdown.openFile', { href })}
              {...props}
            >
              {children}
            </a>
          );
        }

        // External link: open in new tab (existing behavior)
        return (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-blue-600 dark:text-blue-400 hover:underline"
            {...props}
          >
            {children}
          </a>
        );
      },

      // Table - responsive with horizontal scroll. Cells keep a floor width, or a space-less
      // Korean cell (breakable between any two syllables) is squeezed to one syllable wide
      // before the table ever grows into the scroll (RU-03.2.3 v2 #17). Only a long unbreakable
      // token wraps anywhere (rehypeFoldLongTokensInCells) — wrapping the whole cell anywhere
      // would split ordinary words and identifiers mid-word in a narrow table.
      table({ children }) {
        return (
          <div className="overflow-x-auto my-4">
            <table className="min-w-full border-collapse border border-gray-300 dark:border-gray-600">
              {children}
            </table>
          </div>
        );
      },

      th({ children }) {
        return (
          <th className="min-w-24 border border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-surface-raised px-4 py-2 text-left font-semibold">
            {children}
          </th>
        );
      },

      td({ children }) {
        return (
          <td className="min-w-24 border border-gray-300 dark:border-gray-600 px-4 py-2">
            {children}
          </td>
        );
      },

      // Headings with appropriate sizing and margins
      h1({ children }) {
        return (
          <h1 className="text-2xl font-bold mt-6 mb-4 first:mt-0">{children}</h1>
        );
      },

      h2({ children }) {
        return (
          <h2 className="text-xl font-bold mt-5 mb-3 first:mt-0">{children}</h2>
        );
      },

      h3({ children }) {
        return (
          <h3 className="text-lg font-semibold mt-4 mb-2 first:mt-0">{children}</h3>
        );
      },

      h4({ children }) {
        return (
          <h4 className="text-base font-semibold mt-3 mb-2 first:mt-0">{children}</h4>
        );
      },

      h5({ children }) {
        return (
          <h5 className="text-sm font-semibold mt-3 mb-1 first:mt-0">{children}</h5>
        );
      },

      h6({ children }) {
        return (
          <h6 className="text-sm font-medium mt-2 mb-1 first:mt-0">{children}</h6>
        );
      },

      // Lists with proper indentation
      ul({ children }) {
        return <ul className="list-disc list-outside pl-5 my-2 space-y-1">{children}</ul>;
      },

      ol({ children }) {
        return <ol className="list-decimal list-outside pl-5 my-2 space-y-1">{children}</ol>;
      },

      li({ children }) {
        return <li className="[&>p]:inline [&>p]:my-0">{children}</li>;
      },

      // Paragraph
      p({ children }) {
        return <p className="my-2 first:mt-0 last:mb-0">{children}</p>;
      },

      // Blockquote
      blockquote({ children }) {
        return (
          <blockquote className="border-l-4 border-gray-300 dark:border-surface-line-strong pl-4 my-4 italic text-gray-700 dark:text-gray-200">
            {children}
          </blockquote>
        );
      },

      // Images - resolve relative paths via /fs/raw API
      img({ src, alt, ...imgProps }) {
        if (src && !isExternalUrl(src)) {
          const slug = propProjectSlug ?? useMessageStore.getState().currentProjectSlug;
          if (slug) {
            let decoded: string;
            try { decoded = decodeURIComponent(src); } catch { decoded = src; }
            const resolved = resolvePath(basePath, stripWindowsDriveSlash(decoded));
            src = `/api/projects/${slug}/fs/raw?path=${encodeURIComponent(resolved)}`;
          }
        }
        return (
          <MarkdownImage
            src={src}
            alt={alt}
            imgProps={imgProps}
            projectSlug={propProjectSlug ?? useMessageStore.getState().currentProjectSlug}
          />
        );
      },

      // Horizontal rule
      hr() {
        return <hr className="my-2 border-gray-300 dark:border-gray-600" />;
      },

      // Strong (bold)
      strong({ children }) {
        return <strong className="font-bold">{children}</strong>;
      },

      // Emphasis (italic)
      em({ children }) {
        return <em className="italic">{children}</em>;
      },
    }),
    [onCodeCopy, t, propProjectSlug, basePath]
  );

  // Intercept copy to strip HTML tags from clipboard
  const handleCopy = useCallback((e: React.ClipboardEvent) => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) return;
    e.preventDefault();
    const plainText = selection.toString();
    e.clipboardData.setData('text/plain', plainText);
  }, []);

  return (
    <div
      className="prose prose-sm dark:prose-invert max-w-none break-words [&_code]:before:content-none [&_code]:after:content-none [&_hr]:my-2"
      onCopy={handleCopy}
    >
      <ReactMarkdown
        remarkPlugins={keepLineBreaks ? [[remarkGfm, { singleTilde: false }], remarkSoftBreaks] : [[remarkGfm, { singleTilde: false }]]}
        rehypePlugins={[rehypeKeepPlaceholderTags, rehypeRaw, [rehypeSanitize, sanitizeSchema], rehypeFoldLongTokensInCells]}
        components={components}
        urlTransform={urlTransform}
      >
        {processedContent}
      </ReactMarkdown>
    </div>
  );
});
