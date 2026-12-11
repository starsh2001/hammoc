/**
 * RU-10.2.2 v2 verdict regression #14 — the exact-count response names the hash of the
 * text the server actually counted, so a stale request hash cannot file the new text's
 * number under the old text.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import fsSync from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const countTokensMock = vi.fn();
vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn(() => ({ messages: { countTokens: countTokensMock } })),
}));
vi.mock('../claudeMdService.js', () => ({ claudeMdService: { read: vi.fn() } }));
vi.mock('../harnessSkillService.js', () => ({ harnessSkillService: { listCards: vi.fn() } }));
vi.mock('../contextBuilderService.js', () => ({ contextBuilderService: { readManifest: vi.fn() } }));
vi.mock('../projectService.js', () => ({ projectService: { resolveOriginalPath: vi.fn() } }));

import { tokenCountService } from '../tokenCountService.js';
import { claudeMdService } from '../claudeMdService.js';

let tmpHome: string;

beforeEach(() => {
  tmpHome = fsSync.mkdtempSync(path.join(os.tmpdir(), 'tok-ru1022-'));
  vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
  countTokensMock.mockReset();
  process.env.ANTHROPIC_API_KEY = 'test-key';
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.ANTHROPIC_API_KEY;
  fsSync.rmSync(tmpHome, { recursive: true, force: true });
});

describe('RU-10.2.2 v2 #14 — exact count carries the counted hash', () => {
  it('the response hash is the sha256 of the text the server read, not the request hint', async () => {
    const text = 'RU1022-B text after an outside edit';
    vi.mocked(claudeMdService.read).mockImplementation(async (ref) => {
      if (ref.scope === 'project') {
        return { content: text, absolutePath: '/p/CLAUDE.md' } as Awaited<ReturnType<typeof claudeMdService.read>>;
      }
      throw Object.assign(new Error('not found'), { code: 'HARNESS_FILE_NOT_FOUND' });
    });
    countTokensMock.mockResolvedValue({ input_tokens: 7 });

    const staleHashOfA = createHash('sha256').update('RU1022-A text the list was built from').digest('hex');
    const res = await tokenCountService.exactCount('p', { kind: 'claudeMd-project', contentHash: staleHashOfA });
    expect(res.tokens).toBe(7);
    expect(res.contentHash).toBe(createHash('sha256').update(text).digest('hex'));
    expect(res.contentHash).not.toBe(staleHashOfA);
  });
});
