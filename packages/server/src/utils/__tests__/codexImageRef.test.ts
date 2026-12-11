/**
 * RU-08 v2 #12 — codex image materialization writes atomically, so a write
 * cut short never leaves a truncated file under the content-hash name (whose
 * existence is the dedupe key).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';

const failNextWrite = { on: false };

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    writeFileSync: (file: string, data: Buffer, ...rest: unknown[]) => {
      if (failNextWrite.on) {
        failNextWrite.on = false;
        // Disk fills mid-write: half the bytes land, then ENOSPC.
        actual.writeFileSync(file, data.subarray(0, Math.floor(data.length / 2)));
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return (actual.writeFileSync as (...a: unknown[]) => void)(file, data, ...rest);
    },
  };
});

vi.mock('sharp', () => ({
  default: () => ({
    resize: () => ({ toBuffer: () => Promise.reject(new Error('no thumbnail in this test')) }),
  }),
}));

const fs = await import('fs');
const { codexImageRefFromBase64 } = await import('../codexImageRef.js');
const { buildImageFilename, getImageDir } = await import('../imageUtils.js');

describe('codexImageRefFromBase64 — atomic write (RU-08 v2 #12)', () => {
  let projectDir: string;
  const ctx = () => ({ projectSlug: 'p', projectDir });
  const bytes = Buffer.alloc(4096, 7);
  const data = bytes.toString('base64');

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-image-ref-'));
  });
  afterEach(() => {
    failNextWrite.on = false;
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it('a write cut short leaves no file, and the next call stores the full image', () => {
    const finalPath = path.join(getImageDir(projectDir, 's1'), buildImageFilename(data, 'image/png')!);

    failNextWrite.on = true;
    expect(codexImageRefFromBase64(data, 'image/png', 'gen.png', ctx(), 's1')).toBeNull();
    expect(fs.existsSync(finalPath)).toBe(false);
    expect(fs.readdirSync(path.dirname(finalPath))).toEqual([]); // temp file cleaned up

    const ref = codexImageRefFromBase64(data, 'image/png', 'gen.png', ctx(), 's1');
    expect(ref?.url).toContain(path.basename(finalPath));
    expect(fs.readFileSync(finalPath).equals(bytes)).toBe(true);
  });
});
