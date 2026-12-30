import type { HamiSummary } from './hammocClient.js';

/** Same names as the Hammoc UI (Hammoc groups pending decisions and unread items under a single "alerts" label). */
const KIND_LABEL = { decision: '선택 대기', inProgress: '진행 중', unread: '알림' } as const;

/** Condense the Hami summary into a few lines for the glasses screen. */
export function formatSummary(s: HamiSummary): string {
  // Same as the chips on the Hami card: alerts = pending decisions + unread
  const lines = [`알림 ${s.decisions + s.unread} · 진행 중 ${s.inProgress}`];
  if (s.latest) {
    const title = s.latest.title ? ` ${truncate(s.latest.title, 60)}` : '';
    lines.push(`최근: [${KIND_LABEL[s.latest.kind]}] ${s.latest.projectSlug}${title}`);
  }
  return lines.join('\n');
}

/** Max characters a glasses text box accepts in one send (2000), minus room for the header. */
const REPLY_MAX = 1700;

/**
 * Tidy a Hami reply for reading on the glasses. Markdown symbols show up verbatim on the glasses,
 * so strip them, and cut the text if it is too long. The glasses firmware scrolls overflowing text.
 */
export function formatReply(markdown: string, max = REPLY_MAX): string {
  let text = markdown
    .replace(/```[\s\S]*?```/g, '(코드 생략)')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '· ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length > max) text = `${text.slice(0, max)}\n…(나머지는 Hammoc에서)`;
  return text;
}

/**
 * Truncate by UTF-8 byte count. The glasses' text limits are in bytes, not characters
 * (63 bytes per list item; a Korean character takes 3 bytes).
 */
export function truncateBytes(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= maxBytes) return text;
  const ellipsis = "…";
  let out = "";
  let used = encoder.encode(ellipsis).length;
  for (const ch of text) {
    const n = encoder.encode(ch).length;
    if (used + n > maxBytes) break;
    out += ch;
    used += n;
  }
  return out + ellipsis;
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
