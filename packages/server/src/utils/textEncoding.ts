/**
 * Text encodings the file editor reads and writes back (RU-12.1.1 v2 #28,
 * owner answer 2026-11-06): UTF-8 with or without its byte-order mark, and
 * UTF-16 named by its byte-order mark. UTF-16 without a mark is not guessed —
 * it stays binary.
 */

export type TextEncoding = 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be';

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

const UTF16_BOM: Record<'utf-16le' | 'utf-16be', Buffer> = {
  'utf-16le': Buffer.from([0xff, 0xfe]),
  'utf-16be': Buffer.from([0xfe, 0xff]),
};

/**
 * The UTF-16 encoding whose byte-order mark `head` (the first bytes of a file
 * of `size` bytes) opens with, when what follows reads as UTF-16 text: an even
 * size, no NUL character, every surrogate paired. Null otherwise.
 */
export function utf16BomEncoding(head: Buffer, size: number): 'utf-16le' | 'utf-16be' | null {
  const encoding = head[0] === 0xff && head[1] === 0xfe ? 'utf-16le'
    : head[0] === 0xfe && head[1] === 0xff ? 'utf-16be'
      : null;
  if (encoding === null || size % 2 !== 0) return null;
  const end = head.length - (head.length % 2);
  const unitAt = (i: number) => (encoding === 'utf-16le' ? head.readUInt16LE(i) : head.readUInt16BE(i));
  for (let i = 2; i < end; i += 2) {
    const unit = unitAt(i);
    if (unit === 0) return null;
    if (unit >= 0xdc00 && unit <= 0xdfff) return null;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      // The low half may lie past the bytes sniffed.
      if (i + 2 >= end) return end < size ? encoding : null;
      const next = unitAt(i + 2);
      if (next < 0xdc00 || next > 0xdfff) return null;
      i += 2;
    }
  }
  return encoding;
}

/**
 * `text` without the U+FEFF a plain `'utf-8'` decode keeps from a byte-order
 * mark — for an editor shown the text of a file whose save puts the mark back
 * (RU-10.1.1 v2 #22).
 */
export function withoutBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

/** Whether `head` opens with the UTF-8 byte-order mark. */
export function hasUtf8Bom(head: Buffer): boolean {
  return head.subarray(0, 3).equals(UTF8_BOM);
}

/**
 * The text of `bytes` stored in `encoding`. The byte-order mark of
 * `'utf-8-bom'` and UTF-16 is left out ({@link encodeText} writes it back);
 * plain `'utf-8'` decodes every byte, so a mark there stays in the text as
 * U+FEFF — readers outside the file editor rely on that.
 */
export function decodeText(bytes: Buffer, encoding: TextEncoding): string {
  if (encoding === 'utf-8') return bytes.toString('utf8');
  if (encoding === 'utf-8-bom') return bytes.subarray(hasUtf8Bom(bytes) ? 3 : 0).toString('utf8');
  const start = bytes.subarray(0, 2).equals(UTF16_BOM[encoding]) ? 2 : 0;
  const body = Buffer.from(bytes.subarray(start, bytes.length - ((bytes.length - start) % 2)));
  if (encoding === 'utf-16be') body.swap16();
  return body.toString('utf16le');
}

/**
 * The bytes that store `text` in `encoding` — `'utf-8-bom'` and UTF-16 with
 * their byte-order mark. A text that already opens with U+FEFF (an editor that
 * read the file before the mark was left out) gets no second mark.
 */
export function encodeText(text: string, encoding: TextEncoding): Buffer {
  if (encoding === 'utf-8') return Buffer.from(text, 'utf8');
  if (encoding === 'utf-8-bom') return Buffer.concat([UTF8_BOM, Buffer.from(withoutBom(text), 'utf8')]);
  const body = Buffer.from(text, 'utf16le');
  if (encoding === 'utf-16be') body.swap16();
  return Buffer.concat([UTF16_BOM[encoding], body]);
}
