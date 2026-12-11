/**
 * Story 52.1, Task 6.3 — REAL-session measurement harness (SM Decision 4).
 *
 * Runs OUTSIDE vitest (not *.test.ts — excluded from the default suite by
 * name) because it needs real Claude credentials, network, and a few short
 * paid turns. See harness/README.md for how to run and what it costs.
 *
 * What it measures, with the PRODUCT adapter (existing entry points only):
 *  ⑴ a spawned turn's transcript lands in the REAL session store
 *    (~/.claude/projects/<encoded scratch dir>/<sessionId>.jsonl);
 *  ⑵ the runner's checkpoint references that session/turn;
 *  ⑶ after a "restart" (fresh registry + runner over the same checkpoint)
 *    resume replays every completed call with ZERO engine calls, and the
 *    transcript judge reads that real JSONL.
 *
 * Checkpoints go to a TEMP Hammoc home via HAMMOC_HOME_OVERRIDE (set before
 * any runner import resolves paths); the real ~/.claude is intentionally
 *  real — the whole point is transcripts in the real session store.
 */
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Checkpoint isolation MUST be in place before path resolution happens.
process.env.HAMMOC_HOME_OVERRIDE = mkdtempSync(join(tmpdir(), 'hs-runner-harness-home-'));

const { initializeWebSocket, shutdownEngineResidency } = await import(
  '../../../handlers/websocket.js'
);
const { ScriptRunnerRegistry } = await import('../scriptRunnerRegistry.js');
const { ProductScriptEngine } = await import('../productEngine.js');
const { judgeFromTranscript } = await import('../transcriptJudge.js');
const { CheckpointStore } = await import('../checkpointStore.js');

const PROJECT_SLUG = 'script-runner-harness';
const MODEL = process.env.HS_MODEL ?? 'claude-haiku-4-5-20251001';

interface Check {
  label: string;
  pass: boolean;
  detail?: string;
}
const checks: Check[] = [];
function expect(cond: boolean, label: string, detail?: string): void {
  checks.push({ label, pass: cond, detail: cond ? undefined : detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond || !detail ? '' : ` — ${detail}`}`);
}

async function main(): Promise<number> {
  // Scratch cwd keeps the dev repo's session history clean (51.3 precedent).
  const scratchDir = mkdtempSync(join(tmpdir(), 'hs-runner-harness-cwd-'));

  // The spawn/stream entry points require an initialized socket layer.
  const httpServer = createServer();
  const io = await initializeWebSocket(httpServer);
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));

  const source = `
    const s = await api.session();
    const a = await s.prompt('Reply with exactly one word: apple');
    api.log('first turn: ' + a);
    const b = await s.prompt('Reply with exactly one word: banana');
    return [a, b];
  `;

  const registry = new ScriptRunnerRegistry();
  const engine1 = new ProductScriptEngine({
    projectSlug: PROJECT_SLUG,
    workingDirectory: scratchDir,
    model: MODEL,
  });
  const { descriptor, runner } = registry.create({
    projectSlug: PROJECT_SLUG,
    source,
    engine: engine1,
    scriptName: 'harness-probe',
    // Park after both turns complete → the instance pauses before script end,
    // so the restart below resumes and replays through the product judge path.
    runnerOptions: { pauseAfterCompletedCalls: 2 },
  });
  console.log(`instance ${descriptor.instanceId} (${descriptor.displayName}) starting…`);

  const first = await runner.start(source);
  expect(first.status === 'paused', 'run 1 pauses after both real turns completed', JSON.stringify(first));
  expect(engine1.callCount === 2, 'run 1 fired exactly two real engine turns', `calls=${engine1.callCount}`);

  const store = new CheckpointStore(PROJECT_SLUG, descriptor.instanceId);
  const records = store.load();
  const completed = records.filter((r) => r.type === 'completed');
  expect(completed.length === 2, 'checkpoint holds two completed records', `n=${completed.length}`);

  const sessionId = completed[0]?.type === 'completed' ? completed[0].sessionId : '';
  const transcriptPath = engine1.transcriptPathFor(sessionId);
  expect(
    existsSync(transcriptPath),
    '⑴ transcript exists in the REAL session store',
    transcriptPath,
  );
  expect(
    completed.every((r) => r.type === 'completed' && r.sessionId === sessionId && r.response.length > 0),
    '⑵ checkpoint records point at that session and carry response bodies',
  );

  // "Restart": a fresh registry restores the instance list from disk, a fresh
  // runner resumes over the same checkpoint — replay must not touch the engine.
  const registry2 = new ScriptRunnerRegistry();
  const restored = registry2.restore(PROJECT_SLUG);
  const restoredDescriptor = restored.find((d) => d.instanceId === descriptor.instanceId);
  expect(restoredDescriptor?.state === 'paused', 'restart restores the instance as paused', JSON.stringify(restored));

  const engine2 = new ProductScriptEngine({
    projectSlug: PROJECT_SLUG,
    workingDirectory: scratchDir,
    model: MODEL,
  });
  const runner2 = registry2.attachRunner(PROJECT_SLUG, descriptor.instanceId, engine2)!;
  const second = await runner2.resume();
  expect(second.status === 'completed', 'resume after restart completes the script', JSON.stringify(second));
  expect(engine2.callCount === 0, 'replay fires ZERO engine calls (cache only)', `calls=${engine2.callCount}`);

  // ⑶ the judge consumes the real transcript through the existing parser.
  const firstCall = completed[0];
  if (firstCall?.type === 'completed') {
    const judged = await judgeFromTranscript({
      transcriptPath,
      prompt: firstCall.prompt,
      occurrence: 1,
      promptUuid: firstCall.promptUuid,
    });
    expect(
      judged.verdict === 'completed' && judged.response.length > 0,
      '⑶ transcript judge reads the real JSONL and harvests the answer',
      JSON.stringify(judged.verdict === 'completed' ? judged.evidence : judged),
    );
  }

  io.close();
  httpServer.close();
  await shutdownEngineResidency().catch(() => undefined);
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    // best-effort — a Windows handle can outlive the turn (EBUSY); the
    // scratch dir is in OS temp anyway.
  }

  const failed = checks.filter((c) => !c.pass);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  return failed.length === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('harness failed:', err);
    process.exit(1);
  });
