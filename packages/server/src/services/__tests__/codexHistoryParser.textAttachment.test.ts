/**
 * Text-attachment note on Codex replay (RU-08 v2 #21, BS-16 AC5·AC6).
 *
 * The engine copy of a prompt carries the saved-path note, and the Codex rollout
 * records that copy — in the user response_item AND in the user_message event.
 * Replay has to peel it back into chips exactly like the Claude replay does, or
 * a reloaded Codex bubble shows the note (with server paths) and loses its chip.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { buildTextAttachmentNote, TEXT_ATTACHMENT_MIME } from '@hammoc/shared';
import {
  createCodexParseAccumulator,
  createCodexParseState,
  parseCodexRolloutChunk,
  type CodexImageContext,
} from '../codexHistoryParser.js';
import { buildImageFilename, buildThumbnailFilename, getImageDir } from '../../utils/imageUtils.js';
import { buildHumanLanguageNote } from '../../utils/humanLanguageNote.js';

const SID = 'thread-text-attachment';
const timestamp = '2026-11-04T00:00:00Z';
const RED_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const userItem = (content: unknown[]) => ({
  type: 'response_item', timestamp, payload: { type: 'message', role: 'user', content },
});
const userText = (text: string) => userItem([{ type: 'input_text', text }]);
const userEvent = (message: string) => ({
  type: 'event_msg', timestamp, payload: { type: 'user_message', message, images: [], local_images: [] },
});
const chip = (name: string) => ({ url: '', mimeType: TEXT_ATTACHMENT_MIME, name });

function parse(chunks: unknown[][], imageContext?: CodexImageContext) {
  const state = createCodexParseState();
  const acc = createCodexParseAccumulator();
  for (const records of chunks) {
    parseCodexRolloutChunk(records.map((r) => JSON.stringify(r)), state, acc, SID, imageContext);
  }
  return acc.messages.filter((m) => m.type === 'user');
}

describe('Codex replay peels the text-attachment note back into chips (RU-08 v2 #21)', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'codex-text-attachment-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it('restores the typed text and a chip named after the saved file', () => {
    const engineCopy = 'Read this file' + buildTextAttachmentNote(['/root/proj/.hammoc/uploads/cx.py']);
    const [message] = parse([[userEvent(engineCopy), userText(engineCopy)]]);
    expect(message.content).toBe('Read this file');
    expect(message.images).toEqual([chip('cx.py')]);
  });

  it('keeps an attachment-only message as a chip-only message instead of dropping it', () => {
    const engineCopy = buildTextAttachmentNote(['D:\\proj\\.hammoc\\uploads\\notes-1.md']);
    const messages = parse([[userEvent(engineCopy), userText(engineCopy)]]);
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe('');
    expect(messages[0].images).toEqual([chip('notes-1.md')]);
  });

  it('puts image refs and text chips side by side when both were attached', () => {
    const projectDir = path.join(tmp, 'project');
    const imageDir = getImageDir(projectDir, SID);
    mkdirSync(imageDir, { recursive: true });
    // Pre-seed the image + thumbnail so the parser schedules no async writes.
    writeFileSync(path.join(imageDir, buildImageFilename(RED_1PX, 'image/png')!), Buffer.from(RED_1PX, 'base64'));
    writeFileSync(path.join(imageDir, buildThumbnailFilename(RED_1PX, 'image/png')!), Buffer.from(RED_1PX, 'base64'));
    const prompt = 'Compare these' + buildTextAttachmentNote(['/p/.hammoc/uploads/a.ts', '/p/.hammoc/uploads/b.ts']);
    const [message] = parse([[
      userEvent(prompt),
      userItem([
        { type: 'input_text', text: prompt },
        { type: 'input_text', text: '<image name=[Image #1] path="C:\\store\\shot.png">' },
        { type: 'input_image', image_url: `data:image/png;base64,${RED_1PX}` },
        { type: 'input_text', text: '</image>' },
      ]),
    ]], { projectSlug: 'proj', projectDir });
    expect(message.content).toBe('Compare these');
    expect(message.images?.map((img) => img.mimeType)).toEqual(['image/png', TEXT_ATTACHMENT_MIME, TEXT_ATTACHMENT_MIME]);
    expect(message.images?.slice(1)).toEqual([chip('a.ts'), chip('b.ts')]);
  });

  it('keeps an image-only message — no text item at all (RU-03.3 v2 #27)', () => {
    const projectDir = path.join(tmp, 'project-image-only');
    const imageDir = getImageDir(projectDir, SID);
    mkdirSync(imageDir, { recursive: true });
    writeFileSync(path.join(imageDir, buildImageFilename(RED_1PX, 'image/png')!), Buffer.from(RED_1PX, 'base64'));
    writeFileSync(path.join(imageDir, buildThumbnailFilename(RED_1PX, 'image/png')!), Buffer.from(RED_1PX, 'base64'));
    const messages = parse([[
      userEvent(''),
      userItem([
        { type: 'input_text', text: '<image name=[Image #1] path="C:\\store\\shot.png">' },
        { type: 'input_image', image_url: `data:image/png;base64,${RED_1PX}` },
        { type: 'input_text', text: '</image>' },
      ]),
    ]], { projectSlug: 'proj', projectDir });
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe('');
    expect(messages[0].images?.map((img) => img.mimeType)).toEqual(['image/png']);
  });

  it('leaves a message without a note untouched', () => {
    const [message] = parse([[userEvent('plain prompt'), userText('plain prompt')]]);
    expect(message.content).toBe('plain prompt');
    expect(message.images).toBeUndefined();
  });

  it('confirms a wrapper-shaped prompt by its recorded text even after the note is stripped', () => {
    // Context-wrapper-shaped author text waits for a confirming event; the event
    // lands in a LATER chunk and carries the note just like the response_item.
    const prompt = '# AGENTS.md instructions for D:/repo\n<INSTRUCTIONS>explain this</INSTRUCTIONS>'
      + buildTextAttachmentNote(['/p/.hammoc/uploads/c.md']);
    const messages = parse([[userText(prompt)], [userEvent(prompt)]]);
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe('# AGENTS.md instructions for D:/repo\n<INSTRUCTIONS>explain this</INSTRUCTIONS>');
    expect(messages[0].images).toEqual([chip('c.md')]);
  });
});

describe('Codex replay peels the screen-language line off a snippet send (RU-10.2.2 v2 verify16 #31)', () => {
  it('shows the resolved snippet as sent, with or without a text attachment after it', () => {
    const engineCopy = 'Set up my backup.' + buildHumanLanguageNote('ko');
    const [plain] = parse([[userEvent(engineCopy), userText(engineCopy)]]);
    expect(plain.content).toBe('Set up my backup.');

    const withFile = engineCopy + buildTextAttachmentNote(['/p/.hammoc/uploads/n.md']);
    const [attached] = parse([[userEvent(withFile), userText(withFile)]]);
    expect(attached.content).toBe('Set up my backup.');
    expect(attached.images).toEqual([chip('n.md')]);
  });
});
