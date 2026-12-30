/**
 * ISSUE-196: the line surgery behind the Codex image cleanup.
 */
import { describe, expect, it } from 'vitest';
import {
  REMOVED_IMAGE_TEXT,
  generatedImageSavedPath,
  isCompactionLine,
  keptImageFiles,
  trimRolloutLine,
} from '../codexRolloutImageTrim.js';
import { buildImageFilename, buildThumbnailFilename } from '../imageUtils.js';

const PNG = 'iVBORw0KGgo' + 'A'.repeat(64);
const JPG = '/9j/4AAQ' + 'B'.repeat(64);
const BIG = 'iVBORw0KGgo' + 'C'.repeat(2000);

const toolOutput = (blocks: string, ordinal = 7) =>
  `{"timestamp":"2026-12-23T07:26:04.281Z","ordinal":${ordinal},"type":"response_item","payload":{"type":"custom_tool_call_output","id":"x","call_id":"c","output":[{"type":"input_text","text":"done"},${blocks}],"metadata":{"used_percent":34.0}}}`;
const img = (data: string, mime = 'image/png') => `{"type":"input_image","image_url":"data:${mime};base64,${data}","detail":"original"}`;
const generated = (result: string, savedPath = 'C:\\\\gen\\\\a.png') =>
  `{"timestamp":"t","ordinal":9,"type":"event_msg","payload":{"type":"item_completed","item":{"type":"Extension","kind":"image_gen.generation","id":"g1","result":"${result}","savedPath":"${savedPath}"}}}`;

describe('isCompactionLine', () => {
  it('matches a top-level compacted record only', () => {
    expect(isCompactionLine('{"timestamp":"t","ordinal":3,"type":"compacted","payload":{}}')).toBe(true);
    expect(isCompactionLine('{"timestamp":"t","type":"compacted","payload":{}}')).toBe(true);
    expect(isCompactionLine('{"timestamp":"t","ordinal":3,"type":"response_item","payload":{"text":"\\"type\\":\\"compacted\\""}}')).toBe(false);
  });
});

describe('trimRolloutLine', () => {
  it('replaces tool-output pictures before the last compaction and keeps every other byte', () => {
    const line = toolOutput(`${img(PNG)},${img(JPG, 'image/jpeg')}`);
    const cut = trimRolloutLine(line, true, () => true);
    expect(cut.imagesRemoved).toBe(2);
    const removed = JSON.stringify({ type: 'input_text', text: REMOVED_IMAGE_TEXT });
    expect(cut.line).toBe(toolOutput(`${removed},${removed}`));
    // `34.0` stays as written — no JSON round trip
    expect(cut.line).toContain('"used_percent":34.0');
    expect(cut.removedFiles).toEqual([
      buildImageFilename(PNG, 'image/png'),
      buildThumbnailFilename(PNG, 'image/png'),
      buildImageFilename(JPG, 'image/jpeg'),
      buildThumbnailFilename(JPG, 'image/jpeg'),
    ]);
  });

  it('leaves pictures after the last compaction', () => {
    const line = toolOutput(img(PNG));
    expect(trimRolloutLine(line, false, () => true)).toMatchObject({ line, imagesRemoved: 0 });
  });

  it('leaves pictures outside tool outputs (a user attachment)', () => {
    const line = `{"timestamp":"t","ordinal":1,"type":"response_item","payload":{"type":"message","role":"user","content":[${img(PNG)}]}}`;
    expect(trimRolloutLine(line, true, () => true).line).toBe(line);
  });

  it("cuts a generated picture's inline copy anywhere, but only while its PNG exists", () => {
    const line = generated(BIG);
    const cut = trimRolloutLine(line, false, () => true);
    expect(cut.generatedStripped).toBe(true);
    expect(cut.line).toBe(generated(''));
    expect(trimRolloutLine(line, false, () => false).line).toBe(line);
  });

  it('cuts a multi-megabyte generated picture (a regex repetition overflowed its stack)', () => {
    const huge = 'iVBORw0KGgo' + 'D'.repeat(6_000_000);
    const cut = trimRolloutLine(generated(huge), false, () => true);
    expect(cut.generatedStripped).toBe(true);
    expect(cut.line).toBe(generated(''));
    const kept = new Set<string>();
    keptImageFiles(generated(huge), cut.line, kept);
    expect(kept.has(buildImageFilename(huge, 'image/png')!)).toBe(true);
  });

  it('leaves a short or unterminated "result" alone and finds a later qualifying one', () => {
    const short = generated('abc');
    expect(trimRolloutLine(short, false, () => true).line).toBe(short);
    const twice = generated(BIG).replace('"id":"g1"', '"id":"g1","result":"short"');
    expect(trimRolloutLine(twice, false, () => true).line).toBe(generated('').replace('"id":"g1"', '"id":"g1","result":"short"'));
  });

  it('never returns a line that does not parse', () => {
    const broken = toolOutput(img(PNG)).replace('"metadata"', '"metadata"x');
    expect(trimRolloutLine(broken, true, () => true).line).toBe(broken);
  });
});

describe('generatedImageSavedPath / keptImageFiles', () => {
  it('reads the saved path of a generation event', () => {
    expect(generatedImageSavedPath(generated(BIG))).toBe('C:\\gen\\a.png');
    expect(generatedImageSavedPath(toolOutput(img(PNG)))).toBeNull();
  });

  it('keeps what a line still carries and the generated picture it names', () => {
    const kept = new Set<string>();
    keptImageFiles(toolOutput(img(PNG)), toolOutput(img(PNG)), kept);
    keptImageFiles(generated(BIG), generated(''), kept);
    expect(kept).toEqual(
      new Set([
        buildImageFilename(PNG, 'image/png'),
        buildThumbnailFilename(PNG, 'image/png'),
        buildImageFilename(BIG, 'image/png'),
        buildThumbnailFilename(BIG, 'image/png'),
      ]),
    );
  });
});
