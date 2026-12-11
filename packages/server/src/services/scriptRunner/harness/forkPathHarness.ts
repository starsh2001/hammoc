/**
 * Story 61.12, Task 1 — REAL-engine measurement of the screen fork path for
 * the runner (outside vitest — credentials, network, a few short paid turns;
 * see harness/README.md).
 *
 * What it measures:
 *  ⑴ `spawnSessionTurn`'s fork leg with a fork point (`resume + forkSession +
 *    resumeSessionAt` — the screen fork's chat:send shape) on a headless
 *    stream: does the new id arrive through the rekey, how long it takes,
 *    does the fork history land in the session buffer, and is the new
 *    transcript the origin up to that reply + the new message;
 *  ⑵ the same leg without a fork point (HEAD fork) — the whole origin + new;
 *  ⑶ a fork point the origin does not hold — refused by the engine, or a
 *    silent fork from somewhere else;
 *  ⑷ the SDK's standalone `forkSession(id, { upToMessageId })` — how its copy
 *    differs from the screen path (message ids, undo snapshots);
 *  ⑸ the origin transcript is unchanged by all of the above.
 *
 * Checkpoints go to a TEMP Hammoc home (HAMMOC_HOME_OVERRIDE, set before any
 * path resolution); transcripts land in the real ~/.claude under the scratch
 * directory's encoded project dir, which the harness deletes at the end
 * unless HS_KEEP=1.
 */
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.HAMMOC_HOME_OVERRIDE = mkdtempSync(join(tmpdir(), 'hs-fork-harness-home-'));

const { initializeWebSocket, shutdownEngineResidency, spawnSessionTurn } = await import(
  '../../../handlers/websocket.js'
);
const { sessionBufferManager } = await import('../../sessionBufferManager.js');
const { ScriptRunnerRegistry } = await import('../scriptRunnerRegistry.js');
const { ProductScriptEngine } = await import('../productEngine.js');
const { CheckpointStore } = await import('../checkpointStore.js');
const sdk = await import('@anthropic-ai/claude-agent-sdk');
const { buildSessionForkSource } = await import('../../hammocMcpRunnerTools.js');

const PROJECT_SLUG = 'script-runner-fork-harness';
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
function note(text: string): void {
  console.log(`NOTE  ${text}`);
}

interface Line {
  type?: string;
  uuid?: string;
  parentUuid?: string | null;
  sessionId?: string;
  isSidechain?: boolean;
  message?: { role?: string; content?: unknown };
}
function readLines(path: string): Line[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Line);
}
function textOf(line: Line): string {
  const c = line.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((b) => (b && typeof b === 'object' && 'text' in b ? String((b as { text: unknown }).text) : ''))
      .join('');
  }
  return '';
}
/** User prompts + assistant texts, in order — the conversation as read. */
function conversation(lines: Line[]): string[] {
  return lines
    .filter((l) => (l.type === 'user' || l.type === 'assistant') && !l.isSidechain)
    .map((l) => `${l.type}:${textOf(l).trim()}`)
    .filter((s) => !s.endsWith(':'));
}

async function fork(
  label: string,
  source: string,
  workingDirectory: string,
  prompt: string,
  atMessageUuid?: string,
): Promise<{ ok: boolean; sessionId?: string; ms: number; kind?: string; message?: string; bufferCount?: number }> {
  const t0 = Date.now();
  const spawned = await spawnSessionTurn({
    prompt,
    workingDirectory,
    projectSlug: PROJECT_SLUG,
    permissionMode: 'dontAsk',
    model: MODEL,
    runnerTurn: true,
    fork: { sourceSessionId: source, ...(atMessageUuid ? { atMessageUuid } : {}) },
  });
  const ms = Date.now() - t0;
  if (!spawned.ok) {
    note(`${label}: spawn not ok after ${ms}ms — ${JSON.stringify(spawned)}`);
    return { ok: false, ms, kind: spawned.kind, message: 'message' in spawned ? String(spawned.message) : undefined };
  }
  const bufferCount = sessionBufferManager.get(spawned.sessionId)?.messages.length;
  note(`${label}: new id ${spawned.sessionId} after ${ms}ms; buffer messages at id time = ${bufferCount ?? 'none'}`);
  const ended = await spawned.turn.ended;
  note(`${label}: turn ended ${JSON.stringify(ended)} after ${Date.now() - t0}ms`);
  return { ok: true, sessionId: spawned.sessionId, ms, bufferCount };
}

async function main(): Promise<number> {
  const scratchRoot = process.env.HS_SCRATCH_ROOT ?? tmpdir();
  const scratchDir = mkdtempSync(join(scratchRoot, 'hs-fork-harness-cwd-'));

  const httpServer = createServer();
  const io = await initializeWebSocket(httpServer);
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));

  // ── the origin: two turns through the product engine (a real runner) ──
  const registry = new ScriptRunnerRegistry();
  const engine = new ProductScriptEngine({ projectSlug: PROJECT_SLUG, workingDirectory: scratchDir, model: MODEL });
  const originSource = `const s = await api.session(); await s.prompt('Reply with exactly one word: ALPHA'); await s.prompt('Reply with exactly one word: BETA'); return 'ok';`;
  const { descriptor, runner } = registry.create({
    projectSlug: PROJECT_SLUG,
    source: originSource,
    engine,
    scriptName: 'fork-harness-origin',
  });
  const first = await runner.start(originSource);
  expect(first.status === 'completed', 'origin script completed (2 real turns)', JSON.stringify(first));
  const records = new CheckpointStore(PROJECT_SLUG, descriptor.instanceId).load();
  const done = records.filter((r) => r.type === 'completed');
  const origin = done[0]?.type === 'completed' ? done[0].sessionId : '';
  const originPath = engine.transcriptPathFor(origin);
  const originBefore = readFileSync(originPath, 'utf8');
  const originLines = readLines(originPath);
  const assistants = originLines.filter((l) => l.type === 'assistant' && !l.isSidechain && textOf(l).trim());
  const alpha = assistants.find((l) => /ALPHA/i.test(textOf(l)));
  const beta = assistants.find((l) => /BETA/i.test(textOf(l)));
  expect(!!alpha?.uuid && !!beta?.uuid, 'origin holds the ALPHA and BETA replies', JSON.stringify(conversation(originLines)));
  note(`origin ${origin}: ${JSON.stringify(conversation(originLines))}`);
  note(`origin snapshot records: ${originLines.filter((l) => l.type === 'file-history-snapshot').length}`);

  // ── ⑴ fork at the ALPHA reply ──
  const f1 = await fork('⑴ at ALPHA', origin, scratchDir, 'Reply with exactly one word: GAMMA', alpha?.uuid);
  expect(f1.ok, '⑴ fork with a fork point gets a new id through the rekey', JSON.stringify(f1));
  if (f1.ok && f1.sessionId) {
    expect(f1.sessionId !== origin, '⑴ the new id is not the origin');
    expect(f1.ms < 30_000, '⑴ id within the 30 s bound', `${f1.ms}ms`);
    expect((f1.bufferCount ?? 0) >= 3, '⑴ fork history was cached in the session buffer', `buffer=${f1.bufferCount}`);
    const p = engine.transcriptPathFor(f1.sessionId);
    expect(existsSync(p), '⑴ new transcript exists', p);
    if (existsSync(p)) {
      const lines = readLines(p);
      const conv = conversation(lines);
      note(`⑴ transcript: ${JSON.stringify(conv)}`);
      expect(conv.some((s) => /ALPHA/.test(s)) && conv.some((s) => /GAMMA/.test(s)), '⑴ holds ALPHA and GAMMA');
      expect(!conv.some((s) => /BETA/.test(s)), '⑴ does NOT hold BETA (copy ended at the fork point)');
      const copied = lines.find((l) => l.uuid === alpha?.uuid);
      note(`⑴ ALPHA reply uuid kept in the fork: ${!!copied}; snapshot records: ${lines.filter((l) => l.type === 'file-history-snapshot').length}`);
    }
  }

  // ── ⑵ HEAD fork ──
  const f2 = await fork('⑵ HEAD', origin, scratchDir, 'Reply with exactly one word: DELTA');
  expect(f2.ok, '⑵ HEAD fork gets a new id', JSON.stringify(f2));
  if (f2.ok && f2.sessionId) {
    note(`⑵ buffer at id time = ${f2.bufferCount ?? 'none'} (the HEAD fork skips the buffer fill)`);
    const p = engine.transcriptPathFor(f2.sessionId);
    if (existsSync(p)) {
      const conv = conversation(readLines(p));
      note(`⑵ transcript: ${JSON.stringify(conv)}`);
      expect(
        conv.some((s) => /ALPHA/.test(s)) && conv.some((s) => /BETA/.test(s)) && conv.some((s) => /DELTA/.test(s)),
        '⑵ holds ALPHA, BETA and DELTA',
      );
    } else {
      expect(false, '⑵ new transcript exists', p);
    }
  }

  // ── ⑶ a fork point the origin does not hold ──
  const ghost = randomUUID();
  const f3 = await fork('⑶ unknown point', origin, scratchDir, 'Reply with exactly one word: EPSILON', ghost);
  if (!f3.ok) {
    note(`⑶ refused: kind=${f3.kind} message=${f3.message}`);
  } else if (f3.sessionId) {
    const p = engine.transcriptPathFor(f3.sessionId);
    if (existsSync(p)) {
      const conv = conversation(readLines(p));
      note(`⑶ NOT refused — transcript: ${JSON.stringify(conv)}`);
    } else {
      note(`⑶ new id ${f3.sessionId} but no transcript`);
    }
  }
  checks.push({ label: '⑶ unknown fork point outcome recorded', pass: true });

  // ── ⑷ the SDK's standalone fork ──
  if (alpha?.uuid) {
    const r = await sdk.forkSession(origin, { dir: scratchDir, upToMessageId: alpha.uuid });
    const p = join(dirname(originPath), `${r.sessionId}.jsonl`);
    if (existsSync(p)) {
      const lines = readLines(p);
      note(`⑷ standalone fork ${r.sessionId}: ${JSON.stringify(conversation(lines))}`);
      note(
        `⑷ ALPHA reply uuid kept: ${lines.some((l) => l.uuid === alpha.uuid)}; snapshot records: ${lines.filter((l) => l.type === 'file-history-snapshot').length}; record types: ${JSON.stringify([...new Set(lines.map((l) => l.type))])}`,
      );
    } else {
      note(`⑷ standalone fork returned ${r.sessionId} but no file at ${p}`);
    }
  }
  if (f1.ok && f1.sessionId) {
    const lines = readLines(engine.transcriptPathFor(f1.sessionId));
    note(`⑴ record types: ${JSON.stringify([...new Set(lines.map((l) => l.type))])}`);
  }

  // ── ⑹ the runner end to end (Story 61.12, Task 7): the source hammoc_session_fork builds,
  //    run by a real runner on the product engine — deferred fork, origin handed back first ──
  const runFork = async (label: string, at: string | undefined, message: string) => {
    const engineR = new ProductScriptEngine({ projectSlug: PROJECT_SLUG, workingDirectory: scratchDir, model: MODEL });
    const src = buildSessionForkSource(origin, at, message);
    const { descriptor: d, runner: r } = registry.create({ projectSlug: PROJECT_SLUG, source: src, engine: engineR, scriptName: `fork-harness-${label}` });
    const out = await r.start(src);
    const recs = new CheckpointStore(PROJECT_SLUG, d.instanceId).load();
    return { out, recs, engineR };
  };
  if (alpha?.uuid) {
    const r1 = await runFork('at', alpha.uuid, 'Reply with exactly one word: ZETA');
    expect(r1.out.status === 'completed' && /ZETA/i.test(String(r1.out.value)), '⑹ runner fork at ALPHA completed with the new reply', JSON.stringify(r1.out));
    const deferred = r1.recs.find((x) => x.type === 'session-deferred' && x.seq === 1);
    const made = r1.recs.find((x) => x.type === 'session-created' && x.seq === 1);
    expect(deferred?.type === 'session-deferred' && deferred.request === `fork:main#0+at:${alpha.uuid}`, '⑹ deferred fork recorded with the fork request', JSON.stringify(deferred));
    expect(
      made?.type === 'session-created' && made.materialized === true && made.parentSessionId === origin && made.request === `fork:main#0+at:${alpha.uuid}`,
      '⑹ acceptance recorded the fork request and the origin',
      JSON.stringify(made),
    );
    if (made?.type === 'session-created') {
      const conv = conversation(readLines(engine.transcriptPathFor(made.sessionId)));
      note(`⑹ runner fork transcript: ${JSON.stringify(conv)}`);
      expect(conv.some((s) => /ALPHA/.test(s)) && conv.some((s) => /ZETA/.test(s)) && !conv.some((s) => /BETA/.test(s)), '⑹ runner fork = origin up to ALPHA + ZETA');
    }
    const r2 = await runFork('head', undefined, 'Reply with exactly one word: ETA');
    expect(r2.out.status === 'completed' && /ETA/i.test(String(r2.out.value)), '⑹ runner HEAD fork completed', JSON.stringify(r2.out));
    const r3 = await runFork('ghost', randomUUID(), 'Reply with exactly one word: THETA');
    const r3Failed = r3.recs.find((x) => x.type === 'call-failed');
    note(`⑹ unknown point outcome: ${JSON.stringify(r3.out)}; failure=${JSON.stringify(r3Failed)}`);
    expect(r3.engineR.callCount === 1 && JSON.stringify(r3.out).includes('INVALID_STATE') || JSON.stringify(r3Failed ?? {}).includes('INVALID_STATE'),
      '⑹ unknown fork point fails INVALID_STATE before sending');
  }

  // ── ⑸ origin untouched ──
  expect(readFileSync(originPath, 'utf8') === originBefore, '⑸ origin transcript unchanged by the forks');

  io.close();
  httpServer.close();
  await shutdownEngineResidency().catch(() => undefined);
  if (process.env.HS_KEEP !== '1') {
    for (const dir of [dirname(originPath), scratchDir, process.env.HAMMOC_HOME_OVERRIDE!]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort (a Windows handle can outlive the turn)
      }
    }
  } else {
    note(`kept: ${dirname(originPath)} ${scratchDir} ${process.env.HAMMOC_HOME_OVERRIDE}`);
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
