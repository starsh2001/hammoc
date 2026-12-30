/**
 * Path Utilities
 * Binary file detection, MIME type mapping, file size constants, and protected path validation.
 * [Source: Story 11.1 - Task 3, Story 11.2 - Task 2]
 */

import fs from 'fs/promises';
import path from 'path';
import { getMethodologyMarkers } from '../services/methodologyRegistry.js';
import { hasUtf8Bom, utf16BomEncoding, type TextEncoding } from './textEncoding.js';

/**
 * Directories protected from deletion without force flag. Methodology marker
 * dirs derive from the detection registry (Epic 43) so a consumer epic's row
 * protects its marker without touching this list.
 */
export const PROTECTED_DIRECTORIES: readonly string[] = [
  '.git',
  'node_modules',
  ...getMethodologyMarkers(),
];

/**
 * Checks if the given relative path is under a protected directory.
 * Protected directories require force=true for deletion.
 * @param relativePath Relative path to check
 * @returns true if the path is under a protected directory
 */
export function isProtectedPath(relativePath: string): boolean {
  const normalized = path.normalize(relativePath);
  const firstSegment = normalized.split(path.sep)[0];
  return PROTECTED_DIRECTORIES.includes(firstSegment);
}

/** Maximum file size for full content response (1MB) */
export const MAX_FILE_SIZE = 1 * 1024 * 1024;

/** Number of bytes to read for binary detection */
const BINARY_CHECK_BYTES = 8192;

/**
 * Extensions whose magic bytes do not contain null (0x00) and therefore
 * evade the null-byte heuristic below. Detected by extension up front.
 */
const BINARY_EXTENSIONS = new Set([
  // Archives
  '.zip', '.gz', '.tar', '.tgz', '.bz2', '.7z', '.rar', '.xz',
  // Documents
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  // Executables / libraries
  '.exe', '.dll', '.so', '.dylib', '.class', '.jar', '.wasm',
  // Databases
  '.db', '.sqlite', '.sqlite3', '.mdb',
  // Media (some already detected by null bytes, but listing for clarity)
  '.mp3', '.mp4', '.avi', '.mov', '.wav', '.ogg', '.flac', '.webm',
  '.webp', '.ico', '.bmp', '.tiff', '.heic',
  // Fonts
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
]);

/**
 * Detect how a file's text is encoded, or null when it is binary.
 * 1. Extension allowlist for formats whose headers lack null bytes (e.g. ZIP, PDF).
 * 2. A UTF-16 byte-order mark followed by UTF-16 text names that encoding —
 *    UTF-16 puts a null byte in every ASCII character, so this comes first.
 * 3. Fallback: read first 8192 bytes and check for null byte presence. UTF-8
 *    that opens with its byte-order mark is named apart ('utf-8-bom') so the
 *    file editor keeps the mark out of the text and writes it back on save.
 * @param filePath Absolute path to the file
 */
export async function detectTextEncoding(filePath: string): Promise<TextEncoding | null> {
  const ext = path.extname(filePath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) {
    return null;
  }

  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(BINARY_CHECK_BYTES);
    const [{ bytesRead }, stat] = await Promise.all([handle.read(buffer, 0, BINARY_CHECK_BYTES, 0), handle.stat()]);
    return textEncodingOfBytes(filePath, buffer.subarray(0, bytesRead), stat.size);
  } finally {
    await handle.close();
  }
}

/**
 * The encoding {@link detectTextEncoding} names for a file at `filePath` of
 * `size` bytes that opens with `head` — so a save can tell how the next read
 * will decode the bytes it just wrote, which may differ from how it read them.
 */
export function textEncodingOfBytes(filePath: string, head: Buffer, size: number): TextEncoding | null {
  if (BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
    return null;
  }
  const sniffed = head.subarray(0, BINARY_CHECK_BYTES);

  const utf16 = utf16BomEncoding(sniffed, size);
  if (utf16) return utf16;

  if (sniffed.includes(0)) return null;
  return hasUtf8Bom(sniffed) ? 'utf-8-bom' : 'utf-8';
}

/**
 * Detect if a file is binary for a reader that decodes text as UTF-8: UTF-16
 * text counts as binary here (shown as binary rather than as garbled
 * characters). Only the file editor decodes it ({@link detectTextEncoding}).
 * UTF-8 with its byte-order mark is text here.
 * @param filePath Absolute path to the file
 * @returns true if the file appears to be binary
 */
export async function isBinaryFile(filePath: string): Promise<boolean> {
  const encoding = await detectTextEncoding(filePath);
  return encoding !== 'utf-8' && encoding !== 'utf-8-bom';
}

/** Extension to MIME type mapping */
const MIME_MAP: Record<string, string> = {
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.js': 'text/javascript',
  '.jsx': 'text/javascript',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.py': 'text/x-python',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  // Media the client's player opens (Story BS-48) — under nosniff a browser plays
  // only what is labelled as audio/video.
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.xml': 'application/xml',
  '.txt': 'text/plain',
  '.sh': 'text/x-shellscript',
  '.env': 'text/plain',
};

/**
 * Get MIME type based on file extension.
 * @param filePath File path (only extension is used)
 * @returns MIME type string
 */
export function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}
