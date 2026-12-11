/**
 * Story 52.5, Task 6 — REAL-SDK fault-injection harness (SM Decision 2).
 *
 * Runs OUTSIDE vitest (not *.test.ts) because it needs real Claude
 * credentials, network, and a few short paid turns — the 51.3 AC9 / 52.1
 * realSessionHarness precedent. See harness/README.md for how to run and
 * what it costs.
 *
 * What it measures, with the PRODUCT adapter (existing entry points only),
 * driving the runner as a CHILD PROCESS and force-killing it at chosen
 * timepoints (51.3 tree-force-kill precedent — the kill is injected in the
 * WORKER, the runner is never modified):
 *
 *  ⑴ 4-timepoint matrix (52.1 SM Decision 5 handover — the product re-measure
 *     of 51.3 AC5): kill BEFORE send (intent only) / AFTER acceptance before
 *     the terminal answer / AFTER the answer before the completed record /
 *     AFTER the record → restart → the recovery ladder judges
 *     ① resend / ② continue / ③ harvest / cache-replay, per contract.
 *  ⑵ meta-write-time kill (52.1 QA handover): a kill during a meta.json write
 *     leaves a readable meta (atomic temp+rename — Task 5.1), and restore
 *     isolates any casualty per instance (Task 5.2).
 *  ⑶ ①/② ambiguous window (AC2 — the window 51.3 could not hit naturally):
 *     kill the engine side IMMEDIATELY after the acceptance signal, aiming for
 *     the state "sent recorded, transcript user record NOT yet written". A
 *     race — retried up to a cap; a HIT is recorded, and a MISS is recorded as
 *     a miss (판정의 정직성). On a hit the default ① resend must complete on
 *     the same session transcript.
 *
 * Kill mechanism: the worker wraps ProductScriptEngine and kills its WHOLE
 * process tree at the configured phase — the SDK's CLI subprocess included
 * (RU-14 5th-pass #17: a self-SIGKILL alone left the CLI running, which kept
 * writing the transcript being judged). Windows: taskkill /T; POSIX: the
 * driver forks the worker as a process-group leader and the worker kills its
 * group. Absolute time is never asserted — only order/arrival/hit (52.3
 * precedent).
 *
 * This single file is BOTH driver and worker: forked with HS_FI_ROLE=worker
 * it runs one killable instance; run directly it is the driver.
 */
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { execFileSync, fork } from 'node:child_process';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
// Type-only imports are erased at runtime, so they never trigger the path
// resolution the worker must defer until HAMMOC_HOME_OVERRIDE is set.
import type { ProductScriptEngine as ProductScriptEngineType } from '../productEngine.js';
import type { EngineSendArgs } from '../types.js';

const MODEL = process.env.HS_MODEL ?? 'claude-haiku-4-5-20251001';
const PROJECT_SLUG = 'script-runner-fi-harness';
const AMBIGUOUS_MAX_TRIES = Number(process.env.HS_AMBIGUOUS_TRIES ?? 12);

type KillPhase =
  | 'pre-send' // kill before engine.send → intent only → ① resend
  | 'post-accept-interrupt' // kill after user record lands, before terminal → ② continue
  | 'pre-record' // kill after terminal answer, before completed record → ③ harvest
  | 'ambiguous'; // kill right after acceptance, aiming before the user record → ① resend

const selfPath = fileURLToPath(import.meta.url);

// ===========================================================================
// WORKER
// ===========================================================================

async function runWorker(): Promise<void> {
  const phase = process.env.HS_FI_PHASE as KillPhase;
  const instanceId = process.env.HS_FI_INSTANCE!;
  const scratchDir = process.env.HS_FI_CWD!;
  // HAMMOC_HOME_OVERRIDE is inherited from the driver (set before any import
  // resolves paths) so worker and driver share the checkpoint directory.

  const { initializeWebSocket } = await import('../../../handlers/websocket.js');
  const { ProductScriptEngine } = await import('../productEngine.js');
  const { CheckpointStore } = await import('../checkpointStore.js');
  const { ScriptRunner } = await import('../hostRunner.js');
  const { parseJSONLFile } = await import('../../historyParser.js');

  const httpServer = createServer();
  const io = await initializeWebSocket(httpServer);
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));

  const die = (): never => {
    try {
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/PID', String(process.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        process.kill(-process.pid, 'SIGKILL'); // the whole group (see spawnWorker)
      }
    } catch {
      // fall through to the self-kill below
    }
    process.kill(process.pid, 'SIGKILL');
    throw new Error('unreachable');
  };

  // Kill-injecting subclass — the ONLY harness-specific code; the runner and
  // the product adapter are untouched. The kill fires ONLY on the FAULTED
  // second turn ('apple'); the warm first turn ('ready') completes normally so
  // the session transcript already exists — the 51.3 matrix shape, where the
  // ladder judges against a REAL prior session (a first-turn kill would just
  // re-run fresh, since no session/transcript exists to anchor a resend).
  class FaultEngine extends (ProductScriptEngine as typeof ProductScriptEngineType) {
    override async send(args: EngineSendArgs) {
      const faulted = args.prompt.includes('apple');
      if (!faulted) return super.send(args); // warm turn — untouched
      if (phase === 'pre-send') {
        // intent is already on disk (host wrote it before calling send); no
        // sent, no transcript record → restart judges ① not-delivered.
        die();
      }
      const wrapped = {
        ...args,
        onAccepted: async (sid: string) => {
          await args.onAccepted?.(sid);
          if (phase === 'ambiguous') {
            // Immediately after the sent anchor — aim to beat the transcript
            // user-record write. Racy; the driver judges hit/miss.
            die();
          }
          if (phase === 'post-accept-interrupt') {
            // Wait until the user record has landed in the transcript, THEN
            // kill before any terminal answer → ② interrupted.
            void (async () => {
              const path = this.transcriptPathFor(sid);
              const hasApple = (content: unknown): boolean =>
                typeof content === 'string'
                  ? content.includes('apple')
                  : Array.isArray(content) &&
                    content.some(
                      (b) => b && typeof b === 'object' && typeof (b as { text?: string }).text === 'string' && (b as { text: string }).text.includes('apple'),
                    );
              for (let i = 0; i < 200; i++) {
                const records = await parseJSONLFile(path).catch(() => []);
                const hasFaultedUser = records.some(
                  (r) => r.type === 'user' && !r.isMeta && hasApple(r.message?.content),
                );
                if (hasFaultedUser) die();
                await new Promise((r) => setTimeout(r, 25));
              }
              die(); // give up waiting — kill anyway (recorded as its verdict)
            })();
          }
        },
      };
      const result = await super.send(wrapped);
      if (phase === 'pre-record') {
        // Terminal answer is in the transcript now, but the completed
        // checkpoint record is not written yet (we die before returning to
        // the host) → restart judges ③ completed → harvest.
        die();
      }
      return result;
    }
  }

  const engine = new FaultEngine({ projectSlug: PROJECT_SLUG, workingDirectory: scratchDir, model: MODEL });
  const store = new CheckpointStore(PROJECT_SLUG, instanceId);
  store.init({
    scriptName: 'fi-probe',
    displayName: 'fi #1',
    createdAt: new Date().toISOString(),
    state: 'created',
    initialSource: '',
  });
  const runner = new ScriptRunner({ store, engine });
  const source = `
    const s = await api.session();
    const warm = await s.prompt('Reply with exactly one word: ready');
    const a = await s.prompt('Reply with exactly one word: apple');
    return [warm, a];
  `;
  process.send?.({ kind: 'started' });
  await runner.start(source).catch(() => undefined);
  // If we reach here the kill did not fire (e.g. a miss on the ambiguous
  // race that streamed through) — tell the driver and exit cleanly.
  process.send?.({ kind: 'survived' });
  io.close();
  httpServer.close();
  process.exit(0);
}

// ===========================================================================
// DRIVER
// ===========================================================================

interface Check {
  label: string;
  pass: boolean;
  detail?: string;
}

async function runDriver(): Promise<number> {
  const home = mkdtempSync(join(tmpdir(), 'hs-fi-home-'));
  process.env.HAMMOC_HOME_OVERRIDE = home;
  const scratchDir = mkdtempSync(join(tmpdir(), 'hs-fi-cwd-'));

  const { initializeWebSocket, shutdownEngineResidency } = await import('../../../handlers/websocket.js');
  const { ScriptRunnerRegistry } = await import('../scriptRunnerRegistry.js');
  const { ProductScriptEngine } = await import('../productEngine.js');
  const { CheckpointStore } = await import('../checkpointStore.js');

  // The driver also needs the socket layer for the RESTART leg's resume.
  const httpServer = createServer();
  const io = await initializeWebSocket(httpServer);
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));

  const checks: Check[] = [];
  const expect = (cond: boolean, label: string, detail?: string) => {
    checks.push({ label, pass: cond, detail: cond ? undefined : detail });
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond || !detail ? '' : ` — ${detail}`}`);
  };

  const spawnWorker = (phase: KillPhase, instanceId: string): Promise<'killed' | 'survived'> =>
    new Promise((resolve) => {
      const child = fork(selfPath, [], {
        execArgv: ['--import', 'tsx'],
        env: {
          ...process.env,
          HS_FI_ROLE: 'worker',
          HS_FI_PHASE: phase,
          HS_FI_INSTANCE: instanceId,
          HS_FI_CWD: scratchDir,
          HAMMOC_HOME_OVERRIDE: home,
        },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        // POSIX: make the worker a process-group leader so its kill can take
        // the SDK CLI subprocess down with it (Windows uses taskkill /T).
        detached: process.platform !== 'win32',
      });
      let survived = false;
      child.on('message', (m: { kind: string }) => {
        if (m.kind === 'survived') survived = true;
      });
      child.on('exit', () => resolve(survived ? 'survived' : 'killed'));
    });

  // The recovery leg: fresh registry + runner over the killed instance's
  // checkpoint, resume, and read the recorded outcome.
  const recover = async (instanceId: string) => {
    const registry = new ScriptRunnerRegistry();
    registry.restore(PROJECT_SLUG);
    const engine = new ProductScriptEngine({ projectSlug: PROJECT_SLUG, workingDirectory: scratchDir, model: MODEL });
    const runner = registry.attachRunner(PROJECT_SLUG, instanceId, engine)!;
    const outcome = await runner.resume();
    return { outcome, runner, engineCalls: engine.callCount };
  };

  const outcomeOf = (runner: { callOutcomes: Array<{ key: string; outcome: string }> }, key: string) =>
    runner.callOutcomes.find((o) => o.key === key)?.outcome;

  // --- ⑴ 4-timepoint matrix -------------------------------------------------

  // Timepoint 1: kill before send → ① resend.
  {
    const id = 'fi-pre-send';
    const killed = await spawnWorker('pre-send', id);
    expect(killed === 'killed', 'T1 pre-send: worker force-killed', killed);
    const { outcome, runner } = await recover(id);
    expect(outcome.status === 'completed', 'T1 restart resumes to completed', JSON.stringify(outcome));
    expect(outcomeOf(runner, 'main:1') === 'recovered-resend', 'T1 verdict = ① resend (faulted 2nd turn on the warm session)', outcomeOf(runner, 'main:1'));
  }

  // Timepoint 2: kill after acceptance, before terminal → ② continue.
  {
    const id = 'fi-interrupt';
    const killed = await spawnWorker('post-accept-interrupt', id);
    expect(killed === 'killed', 'T2 post-accept: worker force-killed', killed);
    const { outcome, runner } = await recover(id);
    expect(outcome.status === 'completed', 'T2 restart resumes to completed', JSON.stringify(outcome));
    const v = outcomeOf(runner, 'main:1');
    expect(v === 'recovered-continue' || v === 'recovered-harvest', 'T2 verdict = ② continue (or ③ if the answer already landed)', v);
  }

  // Timepoint 3: kill after terminal answer, before completed record → ③ harvest.
  {
    const id = 'fi-pre-record';
    const killed = await spawnWorker('pre-record', id);
    expect(killed === 'killed', 'T3 pre-record: worker force-killed', killed);
    const { outcome, runner, engineCalls } = await recover(id);
    expect(outcome.status === 'completed', 'T3 restart resumes to completed', JSON.stringify(outcome));
    expect(outcomeOf(runner, 'main:1') === 'recovered-harvest', 'T3 verdict = ③ harvest', outcomeOf(runner, 'main:1'));
    expect(engineCalls === 0, 'T3 harvest fires ZERO engine calls (transcript is the source)', `calls=${engineCalls}`);
  }

  // Timepoint 4: complete normally (the completed record is on disk), then a
  // restart replays it as cache with zero engine calls. Pause-after-1
  // persists the "after record" state without a real kill.
  {
    const src = 'const s = await api.session(); return await s.prompt("Reply with exactly one word: cache");';
    const engine1 = new ProductScriptEngine({ projectSlug: PROJECT_SLUG, workingDirectory: scratchDir, model: MODEL });
    const registry1 = new ScriptRunnerRegistry();
    const { descriptor, runner } = registry1.create({
      projectSlug: PROJECT_SLUG,
      source: src,
      engine: engine1,
      scriptName: 'fi-probe',
      runnerOptions: { pauseAfterCompletedCalls: 1 },
    });
    const first = await runner.start(src);
    expect(first.status === 'paused', 'T4 first run pauses after the completed record', JSON.stringify(first));
    const { outcome, runner: r2, engineCalls } = await recover(descriptor.instanceId);
    expect(outcome.status === 'completed', 'T4 restart resumes to completed', JSON.stringify(outcome));
    expect(outcomeOf(r2, 'main:0') === 'cache', 'T4 verdict = cache replay', outcomeOf(r2, 'main:0'));
    expect(engineCalls === 0, 'T4 cache replay fires ZERO engine calls', `calls=${engineCalls}`);
  }

  // --- ⑵ meta-write-time kill: atomic write leaves a readable meta ----------
  // Task 5.1/5.2 are unit-tested with a synthetic torn meta; here we confirm
  // the REAL kill path leaves a meta that restore reads (never a torn half),
  // by re-reading each killed instance's meta and restoring the project.
  {
    const registry = new ScriptRunnerRegistry();
    const restored = registry.restore(PROJECT_SLUG);
    const failures = registry.restoreFailures(PROJECT_SLUG);
    expect(failures.length === 0, '⑵ no restore casualties — every killed instance has a readable meta (atomic write)', JSON.stringify(failures));
    expect(restored.length >= 3, '⑵ restore lists the killed instances', `n=${restored.length}`);
    for (const id of ['fi-pre-send', 'fi-interrupt', 'fi-pre-record']) {
      const meta = new CheckpointStore(PROJECT_SLUG, id).readMeta();
      expect(meta !== null, `⑵ ${id} meta.json is readable JSON after a hard kill`, 'unreadable');
    }
  }

  // --- ⑶ ①/② ambiguous window (racy — honest hit/miss) ---------------------
  {
    let hit = false;
    let tries = 0;
    for (; tries < AMBIGUOUS_MAX_TRIES && !hit; tries++) {
      const id = `fi-ambiguous-${tries}`;
      const killed = await spawnWorker('ambiguous', id);
      if (killed !== 'killed') continue;
      // Hit judgment: the FAULTED turn's intent (main:1) is on disk AND the
      // session transcript carries the warm turn but NO 'apple' user record
      // yet — sent recorded, engine-side record not written. The warm turn
      // guarantees the session/transcript exist, so the ① resend has a real
      // session to continue on (the window the contract's ① describes).
      const records = new CheckpointStore(PROJECT_SLUG, id).load();
      const intent = records.find((r) => r.type === 'intent' && r.path === 'main' && r.seq === 1);
      const created = records.find((r) => r.type === 'session-created' || r.type === 'session-loaded');
      const sid = created && (created.type === 'session-created' || created.type === 'session-loaded') ? created.sessionId : null;
      if (!intent || !sid) continue;
      const engineForPath = new ProductScriptEngine({ projectSlug: PROJECT_SLUG, workingDirectory: scratchDir, model: MODEL });
      const transcriptPath = engineForPath.transcriptPathFor(sid);
      const { parseJSONLFile } = await import('../../historyParser.js');
      const trecords = existsSync(transcriptPath) ? await parseJSONLFile(transcriptPath) : [];
      const hasFaultedUserRecord = trecords.some(
        (r) => r.type === 'user' && !r.isMeta && typeof r.message?.content === 'string' && r.message.content.includes('apple'),
      );
      if (hasFaultedUserRecord) continue; // the write beat us — not the window
      hit = true;
      // On a hit the default ① resend must complete on the same session.
      const { outcome, runner } = await recover(id);
      expect(outcome.status === 'completed', '⑶ ambiguous-window hit: ① resend completes on the same session', JSON.stringify(outcome));
      expect(outcomeOf(runner, 'main:1') === 'recovered-resend', '⑶ ambiguous-window verdict = ① resend', outcomeOf(runner, 'main:1'));
    }
    // Honesty: record the hit OR the miss as-is (판정의 정직성) — a miss is not
    // a failure of the contract, only of this race's luck in N tries.
    console.log(hit ? `⑶ ambiguous window HIT after ${tries} tr(y|ies)` : `⑶ ambiguous window MISSED in ${tries} tries (recorded honestly)`);
  }

  io.close();
  httpServer.close();
  await shutdownEngineResidency().catch(() => undefined);
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    /* best-effort (Windows handle) */
  }

  const failed = checks.filter((c) => !c.pass);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  return failed.length === 0 ? 0 : 1;
}

// ===========================================================================

if (process.env.HS_FI_ROLE === 'worker') {
  runWorker().catch((err) => {
    console.error('worker failed:', err);
    process.exit(1);
  });
} else {
  runDriver()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error('fault-injection harness failed:', err);
      process.exit(1);
    });
}
