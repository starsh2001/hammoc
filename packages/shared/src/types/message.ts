/**
 * Message Types
 * Story 5.5: Attachment, ImageAttachment, IMAGE_CONSTRAINTS
 * Story BS-11: PDF attachment (Stage 1) — type union + PDF constraints
 */

// ===== Attachment Types =====

/**
 * Serializable attachment for shared use (client ↔ server)
 * Story 5.5: Image Attachment
 * Story BS-11: 'pdf' variant added
 */
export interface Attachment {
  id: string;
  type: 'image' | 'pdf' | 'text';
  name: string;
  size: number;
  mimeType: string;
  data: string; // Base64 raw data
}

/**
 * Minimal attachment data for WebSocket transmission.
 * Despite the name, carries both images and PDFs (distinguished by mimeType) —
 * renamed in Stage 2 (BS-11 compatibility strategy).
 */
export interface ImageAttachment {
  mimeType: string;
  data: string; // Base64 raw data
  name: string;
}

/**
 * URL-based image reference for client rendering (replaces base64 data in broadcasts/history)
 * Story 27.2: Image Server Storage
 */
export interface ImageRef {
  url: string;
  thumbnailUrl?: string;
  mimeType: string;
  name: string;
  /** The engine dropped this attachment without reading it (a Codex rollout
   *  records the send but no picture — RU-08 v2 #28). Set only on restore. */
  unreadableByEngine?: boolean;
}

/**
 * Image constraint constants.
 * MAX_COUNT is the shared cap for the combined attachment array (images + PDFs).
 */
export const IMAGE_CONSTRAINTS = {
  MAX_SIZE_BYTES: 10 * 1024 * 1024, // 10MB
  MAX_COUNT: 5,
  ACCEPTED_TYPES: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const,
  ACCEPT_STRING: 'image/png,image/jpeg,image/gif,image/webp',
} as const;

/**
 * PDF constraint constants (Story BS-11 Stage 1).
 * No MAX_COUNT here — PDFs share IMAGE_CONSTRAINTS.MAX_COUNT with images.
 */
export const PDF_CONSTRAINTS = {
  MAX_SIZE_BYTES: 20 * 1024 * 1024, // 20MB — base64-encoded ~26.6MB, fits the 32MB request cap
  ACCEPTED_TYPES: ['application/pdf'] as const,
} as const;

/**
 * Combined raw-size cap for the whole attachment array (images + PDFs).
 * Claude API caps the entire request body at 32MB; 20MB raw → ~26.6MB base64,
 * leaving headroom for system prompt / history / tool definitions.
 */
export const ATTACHMENT_TOTAL_MAX_SIZE_BYTES = 20 * 1024 * 1024; // 20MB

/**
 * Text/code attachment constants (Story BS-16).
 *
 * There is NO artificial per-file byte cap for text attachments. Since the v2
 * pivot (2026-07-28) the server persists them as project files and hands the
 * engine a path, so their content never occupies the context window and no
 * token gate is needed — the API's 32MB request cap, covered by the shared
 * ATTACHMENT_TOTAL_MAX_SIZE_BYTES transport guard, is the only ceiling.
 *
 * Wire contract: the client decodes the file (UTF-8, EUC-KR fallback),
 * re-encodes as UTF-8 and ALWAYS sends mimeType 'text/plain'. That MIME also
 * drives the retained document-block mapping used to replay v1-era history,
 * where the API silently DROPS text-source documents carrying any other
 * media_type (measured 2026-07-27, probe-textdoc-attachment.mjs Leg B) —
 * never forward the browser-reported MIME.
 */
export const TEXT_ATTACHMENT_MIME = 'text/plain';

/** Extension allowlist (lowercase, no dot) — docs, data/config, and code. */
export const TEXT_ATTACHMENT_EXTENSIONS: readonly string[] = [
  // docs / plain
  'txt', 'md', 'markdown', 'rst', 'adoc', 'org', 'log', 'text', 'tex', 'bib',
  // data / config
  'json', 'jsonc', 'json5', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini',
  'cfg', 'conf', 'properties', 'env', 'xml', 'csv', 'tsv', 'proto',
  'graphql', 'gql', 'prisma', 'sql', 'plist', 'diff', 'patch',
  // code
  'c', 'h', 'cpp', 'hpp', 'cc', 'hh', 'cxx', 'hxx', 'ino',
  'py', 'pyi', 'ipynb', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'mts', 'cts',
  'java', 'kt', 'kts', 'scala', 'groovy', 'swift', 'm', 'mm',
  'go', 'rs', 'rb', 'erb', 'php', 'cs', 'fs', 'fsx', 'vb',
  'lua', 'pl', 'pm', 'r', 'jl', 'dart', 'ex', 'exs', 'erl', 'hrl',
  'hs', 'elm', 'clj', 'cljs', 'cljc', 'edn', 'ml', 'mli', 'nim', 'zig',
  'd', 'pas', 'asm', 's', 'v', 'sv',
  // shell / build
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'psd1', 'bat', 'cmd',
  'awk', 'mk', 'cmake', 'gradle', 'sbt', 'bzl', 'nix', 'dockerfile',
  // web
  'html', 'htm', 'css', 'scss', 'sass', 'less', 'styl', 'vue', 'svelte', 'astro',
  // misc
  'srt', 'vtt', 'po', 'pot',
];

/** Well-known extensionless / dotfile names (lowercase full filename). */
export const TEXT_ATTACHMENT_FILENAMES: readonly string[] = [
  'makefile', 'dockerfile', 'jenkinsfile', 'vagrantfile', 'gemfile',
  'rakefile', 'procfile', 'brewfile', 'justfile', 'cmakelists.txt',
  'license', 'readme', 'changelog', 'notice', 'authors', 'codeowners',
  '.gitignore', '.gitattributes', '.gitmodules', '.editorconfig',
  '.env', '.env.local', '.env.development', '.env.production', '.env.test',
  '.npmrc', '.prettierrc', '.eslintrc', '.bashrc', '.zshrc', '.vimrc',
];

const TEXT_EXT_SET = new Set(TEXT_ATTACHMENT_EXTENSIONS);
const TEXT_NAME_SET = new Set(TEXT_ATTACHMENT_FILENAMES);

/**
 * Classify a candidate file as a text/code attachment.
 * Rule: browser-reported text/* MIME, OR exact known filename, OR extension
 * in the allowlist. (.md often arrives with an empty or non-standard MIME on
 * Windows, so extension fallback is mandatory — never MIME-only.)
 */
export function isTextAttachmentFile(name: string, mimeType: string): boolean {
  if (mimeType.startsWith('text/')) return true;
  const lower = name.toLowerCase();
  if (TEXT_NAME_SET.has(lower)) return true;
  const dot = lower.lastIndexOf('.');
  if (dot >= 0 && TEXT_EXT_SET.has(lower.slice(dot + 1))) return true;
  return false;
}

/**
 * Saved-path instruction appended to the ENGINE copy of a prompt that carried
 * text attachments (BS-16 v2). Hammoc's own copy of the message — bubble, fork
 * history, session-list preview — deliberately never gets it.
 *
 * The engine copy is not private, though: the SDK writes back the prompt it was
 * handed, so the note is part of the session transcript whether we want it or
 * not. Replay therefore has to be able to UNDO it, which is why the builder and
 * the parser sit together — a future edit to the wording has to touch both, and
 * the round-trip test fails if only one moves. Without that pairing the same
 * message renders one way live and a different way after a reload.
 */
export function buildTextAttachmentNote(savedPaths: string[]): string {
  const many = savedPaths.length > 1;
  const bullets = savedPaths.map((p) => `- ${p}`).join('\n');
  return `\n\n[Attached text file${many ? 's' : ''} saved into the project — read ${many ? 'them' : 'it'} with the Read tool when needed:\n${bullets}]`;
}

/**
 * Tail-anchored because the note is always appended after the user's own text.
 *
 * The newline after each non-final bullet is MANDATORY, and that is a
 * correctness requirement rather than a style choice. With an optional newline
 * (`(?:- [^\n]+\n?)+`) a bullet may stop mid-line wherever the rest begins with
 * "- ", so every " - " inside a file name doubles the number of ways the block
 * can be parsed. A successful match hides this — the greedy first attempt wins —
 * but a FAILED match has to exhaust all of them, and failure is a normal case
 * here: the tail anchor deliberately rejects a note the user quoted mid-message.
 * Measured before this shape was adopted: a 437-byte message with five " - " per
 * line took 131 SECONDS of synchronous CPU. This parser runs on every user
 * message during history replay and on every session's first-prompt preview, on
 * Node's single thread, so one such message would wedge the server and make its
 * own session permanently unopenable.
 */
const TEXT_ATTACHMENT_NOTE_PATTERN =
  /\s*\[Attached text files? saved into the project — read (?:it|them) with the Read tool when needed:\n((?:- [^\n]+\n)*- [^\n]+)\]\s*$/;

/**
 * Inverse of {@link buildTextAttachmentNote}: split a transcript prompt back
 * into what the user actually typed and the paths the note announced.
 * Returns the input unchanged with no paths when there is no note.
 */
export function parseTextAttachmentNote(content: string): { text: string; paths: string[] } {
  const match = content.match(TEXT_ATTACHMENT_NOTE_PATTERN);
  if (!match || match.index === undefined) return { text: content, paths: [] };
  const paths = match[1]
    .split('\n')
    .map((line) => line.replace(/^- /, '').trim())
    .filter(Boolean);
  if (paths.length === 0) return { text: content, paths: [] };
  return { text: content.slice(0, match.index).trimEnd(), paths };
}

/**
 * File-input accept string covering all attachable types (images + PDF +
 * text/code). Extensions are listed explicitly so pickers on OSes without
 * MIME registry entries (e.g. .md on Windows) still allow selection.
 */
export const ATTACHMENT_ACCEPT_STRING = [
  IMAGE_CONSTRAINTS.ACCEPT_STRING,
  'application/pdf',
  'text/plain,text/markdown',
  ...TEXT_ATTACHMENT_EXTENSIONS.map((e) => `.${e}`),
  ...TEXT_ATTACHMENT_FILENAMES.filter((n) => n.startsWith('.')),
].join(',');
