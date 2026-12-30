// Pure path predicates. Grammar loading lives in ./languageExtension — keeping the
// CodeMirror language packages out of this module lets the chat renderer, tool cards and
// file store classify paths without pulling 11 grammars into the entry chunk (BS-28).

/**
 * Check if a file path corresponds to a markdown file.
 */
export function isMarkdownPath(filePath: string): boolean {
  return filePath.toLowerCase().endsWith('.md');
}

/**
 * Check if a file path corresponds to an HTML file.
 */
export function isHtmlPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.html') || lower.endsWith('.htm');
}

const IMAGE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.bmp', '.ico',
]);

/**
 * Check if a file path corresponds to an image file.
 */
export function isImagePath(filePath: string): boolean {
  const lastDotIndex = filePath.lastIndexOf('.');
  if (lastDotIndex === -1) return false;
  return IMAGE_EXTENSIONS.has(filePath.slice(lastDotIndex).toLowerCase());
}

/**
 * Check if a file path corresponds to a PDF file.
 */
export function isPdfPath(filePath: string): boolean {
  return filePath.toLowerCase().endsWith('.pdf');
}

// Formats browsers commonly play (Story BS-48); others (mkv, avi) stay with the editor's
// binary notice and its download.
const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.oga', '.opus', '.flac']);

function extensionOf(filePath: string): string {
  const lastDotIndex = filePath.lastIndexOf('.');
  return lastDotIndex === -1 ? '' : filePath.slice(lastDotIndex).toLowerCase();
}

/** Check if a file path is a video the media player opens. */
export function isVideoPath(filePath: string): boolean {
  return VIDEO_EXTENSIONS.has(extensionOf(filePath));
}

/** Check if a file path is audio the media player opens. */
export function isAudioPath(filePath: string): boolean {
  return AUDIO_EXTENSIONS.has(extensionOf(filePath));
}

const EXTENSION_TO_LANGUAGE_STRING: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.json': 'json',
  '.md': 'markdown',
  '.html': 'html',
  '.css': 'css',
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.java': 'java',
  '.c': 'c',
  '.cpp': 'cpp',
  '.h': 'c',
  '.yaml': 'yaml',
  '.yml': 'yaml',
};

export function getLanguageFromPath(filePath: string): string {
  const lastDotIndex = filePath.lastIndexOf('.');
  if (lastDotIndex === -1) return 'plaintext';
  const ext = filePath.slice(lastDotIndex);
  return EXTENSION_TO_LANGUAGE_STRING[ext] ?? 'plaintext';
}
