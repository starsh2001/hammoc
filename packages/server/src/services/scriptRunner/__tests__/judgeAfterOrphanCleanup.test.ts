/**
 * RU-14.3 v2 #4 — a recovery judgment waits for the boot's orphan cleanup.
 * A crashed server's engine can still be running the very turn being judged
 * (mid tool call its transcript is silent, so the quiet wait passes); the
 * cleanup kills it first. Process table and kills are FAKED.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../handlers/websocket.js', () => ({
  claimRunnerTurn: vi.fn(),
  evictResidentEngine: vi.fn(async () => undefined),
  hydrateSessionBuffer: vi.fn(async () => {}),
  createRunnerCanUseTool: vi.fn(() => undefined),
  finalizeStream: vi.fn(async () => undefined),
  isSessionFreeForRunner: vi.fn(() => true),
  holdRunnerTurn: vi.fn(() => () => undefined),
  rekeyStream: vi.fn(),
  reportDroppedSteers: vi.fn(),
  spawnSessionTurn: vi.fn(),
  broadcastStreamChange: vi.fn(),
}));
vi.mock('../../backgroundTaskService.js', () => ({ survivalEnabled: vi.fn(async () => true) }));

import { cleanupOrphanEngines, stopEngineCensus } from '../../orphanEngineCleanup.js';
import type { CommandRunner } from '../../../utils/engineProcessReaper.js';
import { ProductScriptEngine } from '../productEngine.js';
import { TEST_PROJECT, useTempHammocHome } from './testUtils.js';

const home = useTempHammocHome();

describe('RU-14.3 v2 #4 — the recovery judgment runs after the orphan cleanup', () => {
  it('a judgment asked while the boot cleanup reads the process table waits for it', async () => {
    // A dead previous run is on record, so the cleanup reads the process table — slowly.
    const recordPath = join(home(), '.hammoc', 'server-runs.json');
    mkdirSync(dirname(recordPath), { recursive: true });
    writeFileSync(recordPath, JSON.stringify([{ pid: 1000, startedAt: 0, host: 'h' }]), 'utf8');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const run: CommandRunner = async () => {
      await gate;
      return ''; // unreadable table — the cleanup ends without killing
    };
    const cleanup = cleanupOrphanEngines({ run, platform: 'posix', recordPath, self: { pid: 9000, startedAt: 1, host: 'h' } });

    const engine = new ProductScriptEngine({ projectSlug: TEST_PROJECT, workingDirectory: home(), transcriptQuietMs: 0 });
    const transcript = engine.transcriptPathFor('S1');
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(
      transcript,
      [
        { type: 'user', uuid: 'u1', message: { role: 'user', content: 'P' } },
        { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n',
      'utf8',
    );
    let judged = false;
    const judgment = engine.judge({ sessionId: 'S1', prompt: 'P', occurrence: 1, promptUuid: 'u1' }).then((j) => {
      judged = true;
      return j;
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(judged).toBe(false);

    release();
    expect((await judgment).verdict).toBe('completed');
    await cleanup;
    stopEngineCensus();
  });
});
