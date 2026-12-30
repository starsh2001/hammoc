/**
 * Generated-image restore (ISSUE-136).
 *
 * A Codex imagegen turn is the one tool whose picture is NOT in its own output
 * record: the `custom_tool_call_output` keeps only the harness's truncated
 * stdout, while the full PNG rides the `event_msg:item_completed` record
 * (`Extension` / `image_gen.generation`). Restoring only response_item lines is
 * what made a reloaded session lose the image the live stream had shown.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { parseCodexRollout } from '../codexHistoryParser.js';
import { buildImageFilename, buildThumbnailFilename, getImageDir } from '../../utils/imageUtils.js';

/** 1x1 red PNG — a real decodable image, so the hash filename is meaningful. */
const RED_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const PROMPT = 'A wall mounted speaker labelled MON-2, muted warm interior.';
const THREAD_ID = 'thread-imagegen';
const SLUG = 'D--repo-hammoc';

/** The harness program the model writes for an imagegen call ([observed]). */
const IMAGEGEN_PROGRAM =
  `// @exec: {"yield_time_ms": 120000, "max_output_tokens": 1000}\n` +
  `const r=await tools.image_gen__imagegen({prompt:"${PROMPT}"});store("first",r);text(r);`;

describe('parseCodexRollout — image-generation event ([observed] rollout shape)', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'codex-imagegen-parser-'));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  /** Put the thumbnail in place before parsing. The materializer only schedules
   *  its (async, best-effort) resize when the thumbnail is missing, and an
   *  in-flight resize racing the temp-dir cleanup makes the run flaky — the
   *  same precaution the BS-14 restore tests take. */
  function seedThumbnail(projectDir: string): string {
    const thumbFilename = buildThumbnailFilename(RED_1PX, 'image/png')!;
    const imageDir = getImageDir(projectDir, THREAD_ID);
    mkdirSync(imageDir, { recursive: true });
    writeFileSync(path.join(imageDir, thumbFilename), Buffer.from(RED_1PX, 'base64'));
    return thumbFilename;
  }

  /** One imagegen turn in the measured record order: the exec call, then the
   *  item_completed event carrying the full base64, then the call's own output
   *  whose base64 the upstream already truncated. */
  function writeImagegenRollout(dir: string): string {
    mkdirSync(dir, { recursive: true });
    const rollout = path.join(dir, 'rollout-imagegen.jsonl');
    const lines = [
      JSON.stringify({
        timestamp: '2026-09-14T13:59:15.728Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          status: 'completed',
          call_id: 'call_imagegen',
          name: 'exec',
          input: IMAGEGEN_PROGRAM,
        },
      }),
      JSON.stringify({
        timestamp: '2026-09-14T13:59:41.097Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'Extension',
            kind: 'image_gen.generation',
            id: 'exec-24a9da15',
            status: 'completed',
            revisedPrompt: PROMPT,
            result: RED_1PX,
            transparentBackground: false,
            failure: null,
            savedPath: 'C:\\Users\\me\\.codex\\generated_images\\exec-24a9da15.png',
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-09-14T13:59:41.200Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call_imagegen',
          output: [
            { type: 'input_text', text: 'Script completed\nWall time 25.4 seconds\nOutput:\n' },
            {
              type: 'input_text',
              text: 'Warning: truncated output (original token count: 641365)\n\n{"image_url":"data:image/png;base64,iVBORw0KGg',
            },
          ],
        },
      }),
    ];
    writeFileSync(rollout, lines.join('\n') + '\n');
    return rollout;
  }

  it('restores the picture as its own card, the way the live stream showed it', async () => {
    const projectDir = path.join(tmp, 'project');
    const rollout = writeImagegenRollout(path.join(tmp, 'run'));
    // Pre-write the hash file the way the live path already did, so the restore
    // is a pure dedup.
    const filename = buildImageFilename(RED_1PX, 'image/png')!;
    const thumbFilename = seedThumbnail(projectDir);
    writeFileSync(path.join(getImageDir(projectDir, THREAD_ID), filename), Buffer.from(RED_1PX, 'base64'));

    const messages = await parseCodexRollout(rollout, THREAD_ID, { projectSlug: SLUG, projectDir });

    const tools = messages.filter((m) => m.type === 'tool_use');
    // The harness call keeps its own card; the picture arrives as the card the
    // live stream rendered, carrying the same id the live card had.
    expect(tools.map((m) => m.toolName)).toEqual(['exec', 'image_generation']);
    const card = tools[1];
    expect(card.id).toBe('exec-24a9da15');
    expect(card.toolResult?.images).toEqual([
      {
        url: `/api/projects/${SLUG}/sessions/${THREAD_ID}/images/${filename}`,
        thumbnailUrl: `/api/projects/${SLUG}/sessions/${THREAD_ID}/images/${thumbFilename}`,
        mimeType: 'image/png',
        name: 'generated-image.png',
      },
    ]);
    // Body mirrors the live adapter: rewritten prompt + the CLI's saved path.
    expect(card.toolResult?.output).toBe(
      `${PROMPT}\n\nSaved to C:\\Users\\me\\.codex\\generated_images\\exec-24a9da15.png`
    );
    // The harness card still restores its own (truncated) stdout untouched.
    expect(tools[0].toolResult?.output).toContain('Script completed');
  });

  it('materializes the bytes when no live copy exists (restore on a cold store)', async () => {
    const projectDir = path.join(tmp, 'cold-project');
    const rollout = writeImagegenRollout(path.join(tmp, 'cold-run'));
    seedThumbnail(projectDir);

    const messages = await parseCodexRollout(rollout, THREAD_ID, { projectSlug: SLUG, projectDir });

    const filename = buildImageFilename(RED_1PX, 'image/png')!;
    expect(existsSync(path.join(getImageDir(projectDir, THREAD_ID), filename))).toBe(true);
    const card = messages.find((m) => m.toolName === 'image_generation');
    expect(card?.toolResult?.images).toHaveLength(1);
  });

  it('skips the image card when no project is resolved (no URL scheme to serve it)', async () => {
    const rollout = writeImagegenRollout(path.join(tmp, 'noctx-run'));
    const messages = await parseCodexRollout(rollout, THREAD_ID);
    const tools = messages.filter((m) => m.type === 'tool_use');
    expect(tools.map((m) => m.toolName)).toEqual(['exec']);
    expect(tools[0].toolResult?.output).toContain('Script completed');
  });

  it('shows a collected picture once — at the generation, not again at the fetch', async () => {
    const dir = path.join(tmp, 'collected-run');
    mkdirSync(dir, { recursive: true });
    const rollout = path.join(dir, 'rollout-collected.jsonl');
    // Background cell: the generation event lands first, then a `wait` call
    // collects the cell and its output hands the very same bytes back.
    writeFileSync(
      rollout,
      [
        JSON.stringify({
          timestamp: '2026-09-12T13:00:00.000Z',
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: { type: 'Extension', kind: 'image_gen.generation', id: 'exec-bg', result: RED_1PX, savedPath: 'C:\\gen\\bg.png' },
          },
        }),
        JSON.stringify({
          timestamp: '2026-09-12T13:00:10.000Z',
          type: 'response_item',
          payload: { type: 'function_call', call_id: 'call_wait', name: 'wait', arguments: '{"cell_id":"11"}' },
        }),
        JSON.stringify({
          timestamp: '2026-09-12T13:00:11.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'call_wait',
            output: [
              { type: 'input_text', text: 'cell 11 finished' },
              { type: 'input_image', image_url: `data:image/png;base64,${RED_1PX}` },
            ],
          },
        }),
      ].join('\n') + '\n'
    );

    const collectedProject = path.join(tmp, 'collected-project');
    seedThumbnail(collectedProject);
    const messages = await parseCodexRollout(rollout, THREAD_ID, {
      projectSlug: SLUG,
      projectDir: collectedProject,
    });

    const withImages = messages.filter((m) => (m.toolResult?.images?.length ?? 0) > 0);
    expect(withImages.map((m) => m.toolName)).toEqual(['image_generation']);
    // The collecting card keeps its text, just not a second copy of the picture.
    expect(messages.find((m) => m.toolName === 'wait')?.toolResult?.output).toBe('cell 11 finished');
  });

  it('ignores an image-generation event that produced no bytes', async () => {
    const dir = path.join(tmp, 'failed-run');
    mkdirSync(dir, { recursive: true });
    const rollout = path.join(dir, 'rollout-failed.jsonl');
    writeFileSync(
      rollout,
      JSON.stringify({
        timestamp: '2026-09-14T13:59:41.097Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'Extension', kind: 'image_gen.generation', id: 'exec-failed', status: 'failed', failure: 'moderation_blocked' },
        },
      }) + '\n'
    );
    const messages = await parseCodexRollout(rollout, THREAD_ID, {
      projectSlug: SLUG,
      projectDir: path.join(tmp, 'failed-project'),
    });
    expect(messages).toEqual([]);
  });

  it('ISSUE-196: a picture whose inline copy the image cleanup removed is read from its saved PNG', async () => {
    const dir = path.join(tmp, 'cleaned-run');
    mkdirSync(dir, { recursive: true });
    const saved = path.join(dir, 'exec-cleaned.png');
    writeFileSync(saved, Buffer.from(RED_1PX, 'base64'));
    const projectDir = path.join(tmp, 'cleaned-project');
    seedThumbnail(projectDir);
    const rollout = path.join(dir, 'rollout-cleaned.jsonl');
    const event = (id: string, savedPath: string) =>
      JSON.stringify({
        timestamp: '2026-12-28T00:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'Extension', kind: 'image_gen.generation', id, result: '', revisedPrompt: PROMPT, savedPath } },
      });
    writeFileSync(rollout, [event('exec-cleaned', saved), event('exec-gone', path.join(dir, 'missing.png'))].join('\n') + '\n');
    const messages = await parseCodexRollout(rollout, THREAD_ID, { projectSlug: SLUG, projectDir });
    // The PNG on disk is the picture; a cleaned event whose PNG is gone has nothing to show.
    expect(messages.map((m) => m.id)).toEqual(['exec-cleaned']);
    const filename = buildImageFilename(RED_1PX, 'image/png')!;
    expect(messages[0].toolResult?.images?.[0]?.url).toContain(filename);
    expect(existsSync(path.join(getImageDir(projectDir, THREAD_ID), filename))).toBe(true);
  });
});
