import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

// Unlike historyParser.test.ts, fs is NOT mocked here: parseJSONLTail's contract is byte-offset
// arithmetic against a real file (partial lines, UTF-8 boundaries), which a mocked readFile
// cannot exercise. Only the heavy transitive imports are stubbed.
vi.mock('../sessionService.js', () => ({
  sessionService: {
    getProjectDir: vi.fn((slug: string) => `/mock/projects/${slug}`),
  },
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));
vi.mock('sharp', () => ({ default: vi.fn() }));

import { parseJSONLTail } from '../historyParser.js';

const line = (uuid: string, content: string) =>
  JSON.stringify({ uuid, type: 'assistant', message: { role: 'assistant', content } });

describe('parseJSONLTail', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-tail-'));
    file = path.join(dir, 'session.jsonl');
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reads only the bytes past the offset across successive appends', async () => {
    await fs.writeFile(file, `${line('1', 'a')}\n${line('2', 'b')}\n`);
    const first = await parseJSONLTail(file, 0);
    expect(first.messages.map((m) => m.uuid)).toEqual(['1', '2']);

    await fs.appendFile(file, `${line('3', 'c')}\n`);
    const second = await parseJSONLTail(file, first.nextOffset);
    expect(second.messages.map((m) => m.uuid)).toEqual(['3']);
    expect(second.nextOffset).toBe((await fs.stat(file)).size);
  });

  it('leaves a trailing partial line unconsumed until its newline lands', async () => {
    const complete = `${line('1', 'a')}\n`;
    const partial = line('2', 'b').slice(0, 10);
    await fs.writeFile(file, complete + partial);

    const first = await parseJSONLTail(file, 0);
    expect(first.messages.map((m) => m.uuid)).toEqual(['1']);
    expect(first.nextOffset).toBe(Buffer.byteLength(complete));

    await fs.appendFile(file, `${line('2', 'b').slice(10)}\n`);
    const second = await parseJSONLTail(file, first.nextOffset);
    expect(second.messages.map((m) => m.uuid)).toEqual(['2']);
  });

  it('returns nothing (offset unmoved) when the window holds no complete line', async () => {
    await fs.writeFile(file, '{"uuid":"1","type":"assist');
    const result = await parseJSONLTail(file, 0);
    expect(result.messages).toEqual([]);
    expect(result.nextOffset).toBe(0);
  });

  it('keeps multibyte UTF-8 content intact when resuming from a mid-file offset', async () => {
    const first = `${line('1', '한글 메시지입니다')}\n`;
    await fs.writeFile(file, `${first}${line('2', '두 번째 한글')}\n`);

    const tail = await parseJSONLTail(file, Buffer.byteLength(first));
    expect(tail.messages).toHaveLength(1);
    expect((tail.messages[0] as { message: { content: string } }).message.content).toBe('두 번째 한글');
  });

  it('offsets synthetic uuids by lineIndexBase and skips invalid lines', async () => {
    await fs.writeFile(file, `{"type":"queue-operation"}\nnot-json\n${line('9', 'ok')}\n`);
    const result = await parseJSONLTail(file, 0, 5);
    expect(result.messages.map((m) => m.uuid)).toEqual(['__line-5', '9']);
    expect(result.linesConsumed).toBe(3);
  });

  it('returns an empty result for a missing file', async () => {
    const result = await parseJSONLTail(path.join(dir, 'nope.jsonl'), 0);
    expect(result).toEqual({ messages: [], nextOffset: 0, linesConsumed: 0 });
  });
});
