/**
 * RU-03.3 v2 #27 — a conversation started with attachments and no typed text is a
 * real conversation: the session list names it by its attachments instead of
 * reading its empty first prompt as an empty session (hidden from the list, and
 * shown as "empty" where it is listed).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { buildTextAttachmentNote } from '@hammoc/shared';
import { SessionService } from '../sessionService.js';

const slug = 'attachment-only-project';
let root: string;
let codexRoot: string;
let svc: SessionService;

const projectDir = () => path.join(root, slug);
const userLine = (content: unknown) => JSON.stringify({ type: 'user', message: { role: 'user', content } });
const assistantLine = () => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });

function writeSession(sessionId: string, lines: string[]): void {
  mkdirSync(projectDir(), { recursive: true });
  writeFileSync(path.join(projectDir(), `${sessionId}.jsonl`), `${lines.join('\n')}\n`);
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'attachment-only-sessions-'));
  codexRoot = mkdtempSync(path.join(os.tmpdir(), 'attachment-only-codex-'));
  svc = new SessionService({ claudeProjectsDir: root, codexSessionsDir: codexRoot });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(codexRoot, { recursive: true, force: true });
});

describe('attachment-only first message in the session list (RU-03.3 v2 #27)', () => {
  it('lists an image/PDF-only conversation under its attachment names', async () => {
    writeSession('img-only', [
      userLine([
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' }, title: 'report.pdf' },
      ]),
      assistantLine(),
    ]);

    const page = await svc.listSessionsBySlug(slug, { limit: 20 });
    expect(page!.sessions.map((s) => s.sessionId)).toEqual(['img-only']);
    expect(page!.sessions[0].firstPrompt).toBe('image-1, report.pdf');
  });

  it('names a text-attachment-only conversation by the saved file, not an empty preview', async () => {
    writeSession('text-only', [
      userLine(buildTextAttachmentNote(['/proj/.hammoc/uploads/notes.md']).trim()),
      assistantLine(),
    ]);

    const page = await svc.listSessionsBySlug(slug, { limit: 20 });
    expect(page!.sessions.map((s) => s.sessionId)).toEqual(['text-only']);
    expect(page!.sessions[0].firstPrompt).toBe('notes.md');
  });

  it('keeps the typed text as the preview when there is some', async () => {
    writeSession('typed', [
      userLine([
        { type: 'text', text: 'look at this' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
      ]),
      assistantLine(),
    ]);

    const page = await svc.listSessionsBySlug(slug, { limit: 20 });
    expect(page!.sessions[0].firstPrompt).toBe('look at this');
  });
});
