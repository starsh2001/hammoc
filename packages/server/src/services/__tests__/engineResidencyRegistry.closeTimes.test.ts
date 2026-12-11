/**
 * RU-02 v2 verify9 #10 (docs/code-review/RU-02.verify9.v2.md) — a resident Claude engine writes an
 * untimestamped `cost-state` line as it exits (measured on 0.3.322), and the session list reads the
 * transcript's mtime as the conversation's last activity. Every close the registry makes (idle
 * reclaim, the cap, explicit removal, a relocation, shutdown) keeps the transcript's times when all
 * the close added is such housekeeping. Real files under a temp folder; the engine is faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EngineResidencyRegistry } from '../engineResidencyRegistry.js';
import type { ChatEngine } from '../chatEngine.js';
import { createCloseTimeKeeper, keepTimesAcrossHousekeeping, readTranscriptTimes } from '../../utils/transcriptCloseTimes.js';

const SLUG = 'proj-slug';
const OLD = new Date('2026-01-05T10:00:00.000Z');
const COST_STATE = '{"type":"cost-state","totalCostUSD":0.01}\n';
const ASSISTANT = '{"type":"assistant","timestamp":"2026-12-10T10:00:00.000Z","message":{"content":[]}}\n';

let tmp: string;
const file = (sessionId: string) => path.join(tmp, SLUG, `${sessionId}.jsonl`);
const mtime = (sessionId: string) => fs.statSync(file(sessionId)).mtime.getTime();

function transcript(sessionId: string): void {
  fs.mkdirSync(path.join(tmp, SLUG), { recursive: true });
  fs.writeFileSync(file(sessionId), '{"type":"user","timestamp":"2026-01-05T10:00:00.000Z"}\n');
  fs.utimesSync(file(sessionId), OLD, OLD);
}

/** An engine that appends `lines` to its transcript as it closes (or later, while its process lives on). */
function engine(sessionId: string, opts: { lines?: string; onClose?: () => void; afterClose?: { ms: number; lines: string } } = {}) {
  let live = true;
  let processAlive = true;
  const close = vi.fn(async () => {
    live = false;
    if (opts.lines !== undefined) fs.appendFileSync(file(sessionId), opts.lines);
    opts.onClose?.();
    if (opts.afterClose) {
      const { ms, lines } = opts.afterClose;
      setTimeout(() => { fs.appendFileSync(file(sessionId), lines); processAlive = false; }, ms);
    } else {
      processAlive = false;
    }
  });
  return {
    close,
    setResident: vi.fn(),
    isLive: () => live,
    exitProbe: async () => () => processAlive,
    sendMessageWithCallbacks: vi.fn(),
    setPermissionMode: vi.fn(),
    getPermissionMode: vi.fn(),
    rewindFiles: vi.fn(),
    rewindWarning: null,
  } as unknown as ChatEngine;
}

function registry(config: { idleTimeoutMs?: number; maxEngines?: number } = {}) {
  let t = 1_000;
  const reg = new EngineResidencyRegistry(
    () => ({ idleTimeoutMs: config.idleTimeoutMs ?? 0, maxEngines: config.maxEngines ?? 0, silenceCapMs: 0 }),
    () => t,
  );
  reg.setCloseTimeKeeper(createCloseTimeKeeper({ transcriptPath: (slug, id) => path.join(tmp, slug, `${id}.jsonl`), pollMs: 10 }));
  return { reg, advance: (ms: number) => { t += ms; } };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ru02-v9-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('EngineResidencyRegistry — a close keeps the transcript\'s last activity (RU-02 v2 verify9 #10)', () => {
  it('idle reclaim, the cap, explicit removal, a relocation and shutdown: the housekeeping is written, the time is kept', async () => {
    for (const id of ['idle', 'lru-a', 'lru-b', 'explicit', 'moved', 'shutdown']) transcript(id);

    const idle = registry({ idleTimeoutMs: 60_000 });
    await idle.reg.register('idle', engine('idle', { lines: COST_STATE }), 'sdk', SLUG);
    idle.advance(120_000);
    expect(await idle.reg.sweepIdle()).toEqual(['idle']);

    const cap = registry({ maxEngines: 1 });
    await cap.reg.register('lru-a', engine('lru-a', { lines: COST_STATE }), 'sdk', SLUG);
    cap.advance(10);
    expect(await cap.reg.register('lru-b', engine('lru-b'), 'sdk', SLUG)).toEqual(['lru-a']);

    const other = registry();
    await other.reg.register('explicit', engine('explicit', { lines: COST_STATE }), 'sdk', SLUG);
    await other.reg.remove('explicit');
    await other.reg.register('moved', engine('moved', { lines: COST_STATE }), 'sdk', SLUG);
    expect((await other.reg.recycleIdleForProjects([SLUG], 'relocation')).recycled).toEqual(['moved']);
    await other.reg.register('shutdown', engine('shutdown', { lines: COST_STATE }), 'sdk', SLUG);
    await other.reg.stop();

    for (const id of ['idle', 'lru-a', 'explicit', 'moved', 'shutdown']) {
      expect(fs.readFileSync(file(id), 'utf8')).toContain('"cost-state"');
      expect(mtime(id)).toBe(OLD.getTime());
    }
  });

  it('a timestamped record written during the close is conversation: the time is the write\'s', async () => {
    transcript('s');
    const { reg } = registry();
    await reg.register('s', engine('s', { lines: ASSISTANT + COST_STATE }), 'sdk', SLUG);
    await reg.remove('s');
    expect(mtime('s')).toBeGreaterThan(OLD.getTime());
  });

  it('an engine that writes its housekeeping after close() returned is judged once its process has ended', async () => {
    transcript('s');
    const { reg } = registry();
    await reg.register('s', engine('s', { afterClose: { ms: 150, lines: COST_STATE } }), 'sdk', SLUG);
    await reg.remove('s');
    expect(fs.readFileSync(file('s'), 'utf8')).toContain('"cost-state"');
    expect(mtime('s')).toBe(OLD.getTime());
  });

  it('shutdown does not wait for an engine still exiting, and leaves its time as it is', async () => {
    transcript('s');
    const { reg } = registry();
    await reg.register('s', engine('s', { afterClose: { ms: 150, lines: COST_STATE } }), 'sdk', SLUG);
    await reg.stop();
    await new Promise((r) => setTimeout(r, 250));
    expect(mtime('s')).toBeGreaterThan(OLD.getTime());
  });

  it('a transcript replaced or shrunk during the close is left as it is', async () => {
    transcript('replaced');
    transcript('shrunk');
    const replacing = engine('replaced', {
      onClose: () => {
        fs.rmSync(file('replaced'));
        fs.writeFileSync(file('replaced'), `{"type":"user"}\n${COST_STATE}`);
      },
    });
    const shrinking = engine('shrunk', { onClose: () => fs.writeFileSync(file('shrunk'), '{}\n') });
    const { reg } = registry();
    await reg.register('replaced', replacing, 'sdk', SLUG);
    await reg.register('shrunk', shrinking, 'sdk', SLUG);
    await reg.remove('replaced');
    await reg.remove('shrunk');
    expect(mtime('replaced')).toBeGreaterThan(OLD.getTime());
    expect(mtime('shrunk')).toBeGreaterThan(OLD.getTime());
  });
});

describe('keepTimesAcrossHousekeeping (RU-02 v2 verify9 #10)', () => {
  beforeEach(() => transcript('s'));

  it('a torn or non-JSON appended line is not housekeeping', async () => {
    const before = (await readTranscriptTimes(file('s')))!;
    fs.appendFileSync(file('s'), '{"type":"cost-state"'); // still being written
    expect(await keepTimesAcrossHousekeeping(file('s'), before)).toBe(false);
    expect(mtime('s')).toBeGreaterThan(OLD.getTime());
  });

  it('a write landing between the judgment and the put-back does not keep the old time', async () => {
    const before = (await readTranscriptTimes(file('s')))!;
    fs.appendFileSync(file('s'), COST_STATE);
    const utimes = fs.promises.utimes.bind(fs.promises);
    let first = true;
    vi.spyOn(fs.promises, 'utimes').mockImplementation(async (...args: Parameters<typeof fs.promises.utimes>) => {
      await utimes(...args);
      if (first) {
        first = false;
        fs.appendFileSync(file('s'), ASSISTANT);
        fs.utimesSync(file('s'), OLD, OLD); // the worst case: the late write's own time was lost too
      }
    });
    expect(await keepTimesAcrossHousekeeping(file('s'), before)).toBe(false);
    expect(mtime('s')).toBeGreaterThan(OLD.getTime());
  });
});
