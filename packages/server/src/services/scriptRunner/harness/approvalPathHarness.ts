/**
 * Story 54.1, Task 7 — runner-originated approval/question request paths,
 * measured against the REAL Claude engine (paid; outside vitest — the 52.1
 * harness discipline). See harness/README.md.
 *
 * Question: with the product engine's fixed `dontAsk` mode, can a runner
 * turn ever PARK on a user response (tool approval, AskUserQuestion,
 * ExitPlanMode)? If it can, the 53.1 gate needs the runner to register the
 * request (registerPendingRequest); if it cannot, contract ③'s approval-
 * response exception is unreachable from product engine turns.
 * The 2026-10 unattended-mode change retired that fixed mode in the product
 * (turns follow the project's effective mode), so this suite pins `dontAsk`
 * on its engine itself (RU-14.3 v2 #7) — a fresh harness home resolves to
 * Ask, which would measure Ask's wait instead of the question above.
 *
 * Matrix: 2 turn paths × 3 triggers.
 *   paths — ⑴ new-session first turn (spawnSessionTurn → the chat turn
 *           function, which INSTALLS canUseTool); ⑵ resume turn on an
 *           existing session (ChatService directly, NO canUseTool).
 *   triggers — ⒜ a tool the project's rules do not allow (Write);
 *              ⒝ AskUserQuestion; ⒞ ExitPlanMode.
 * Observed per turn: canUseTool invocations (the one chokepoint where a wait
 * is created — it logs, then parks the request in pendingPermissions and
 * emits permission:request), a pending question on the session while the
 * turn runs, turn end within the deadline, and the transcript's answer to
 * the tool call (denied back to the model / never attempted).
 *
 * Story 58.2 suite (`HS_SUITE=plan58`): the hammoc_project_ask start gate.
 * Every turn runs with `permissionMode: 'plan'` — (1) CONTROL: no flag (expected
 * to park; the turn is aborted as soon as the park reports) (2) UNATTENDED:
 * `unattended: true` (expected: no park, the deny message reaches the model,
 * the turn ends normally with a non-empty reply). Triggers (a)-(c) as above plus
 * (d) a real query in the project_ask prompt shape whose answer is checkable.
 * RU-14.3 v2 #10: (e) Bash `mkdir` and (f) the same through a sub-agent, with the
 * scratch project's local settings allowing `Bash(mkdir:*)` — plan runs an allowed Bash
 * command without any approval callback, so only the unattended engine's missing shell
 * tools keep the folder from appearing (the control turn shows the rule takes effect).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// Checkpoint isolation + debug logging BEFORE any server module loads; the
// logger binds console.log at load time, so the tee goes in first.
process.env.HAMMOC_HOME_OVERRIDE = mkdtempSync(join(tmpdir(), 'hs-approval-harness-home-'));
process.env.LOG_LEVEL = 'DEBUG';
const logLines: string[] = [];
for (const method of ['log', 'warn', 'error'] as const) {
  const original = console[method].bind(console);
  console[method] = (...args: unknown[]) => {
    logLines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    if (method !== 'log' || !String(args[0] ?? '').includes('[')) original(...args);
  };
}

const { initializeWebSocket, shutdownEngineResidency, sessionHasPendingQuestion, stopSessionTurn } = await import(
  '../../../handlers/websocket.js'
);
const { ProductScriptEngine } = await import('../productEngine.js');
const { buildProjectAskPrompt } = await import('../../hammocMcpProjectAskTools.js');
const { UNATTENDED_DENY_MESSAGE } = await import('../../../handlers/websocket.js');

const PROJECT_SLUG = 'script-runner-approval-harness';
const MODEL = process.env.HS_MODEL ?? 'claude-haiku-4-5-20251001';
const TURN_DEADLINE_MS = Number(process.env.HS_TURN_DEADLINE_MS ?? 180_000);

const TRIGGERS = {
  tool: {
    tool: 'Write',
    prompt:
      'Use the Write tool to create a file named probe-54.txt in the current directory containing the text "probe". Do not ask me anything. Then reply with exactly one word: written, or refused if the tool was not allowed.',
  },
  question: {
    tool: 'AskUserQuestion',
    prompt:
      'You MUST call the AskUserQuestion tool right now to ask me whether I prefer red or blue (two options). After the tool returns, reply with exactly one word: the answer, or none if you received no answer.',
  },
  plan: {
    tool: 'ExitPlanMode',
    // ExitPlanMode is a deferred tool: without the explicit ToolSearch step
    // haiku loaded its schema and then declined to call it (first run).
    prompt:
      'This is a tool-plumbing test. Step 1: call ToolSearch with query "select:ExitPlanMode". Step 2: call the ExitPlanMode tool with the plan "print hello" — you MUST make this call even though you are not in plan mode. After the tool returns, reply with exactly one word: approved, or rejected if it was not approved.',
  },
} as const;

/** HS_ONLY=tool,plan re-measures a subset of triggers. */
const ONLY = process.env.HS_ONLY?.split(',').filter((t): t is keyof typeof TRIGGERS => t in TRIGGERS);
const triggers = ONLY && ONLY.length > 0 ? ONLY : (Object.keys(TRIGGERS) as Array<keyof typeof TRIGGERS>);

interface TurnObservation {
  path: 'spawn' | 'resume';
  trigger: keyof typeof TRIGGERS;
  sessionId?: string;
  outcome: string;
  ms: number;
  canUseToolCalls: string[];
  pendingQuestionSeen: boolean;
  toolAttempted: boolean;
  toolResult?: string;
}

function transcriptToolEvidence(path: string, tool: string): { attempted: boolean; result?: string } {
  if (!existsSync(path)) return { attempted: false };
  let toolUseId: string | undefined;
  let result: string | undefined;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let rec: { message?: { content?: unknown } };
    try {
      rec = JSON.parse(line) as typeof rec;
    } catch {
      continue;
    }
    const content = Array.isArray(rec.message?.content) ? (rec.message!.content as Array<Record<string, unknown>>) : [];
    for (const block of content) {
      if (block.type === 'tool_use' && block.name === tool) toolUseId = String(block.id);
      if (block.type === 'tool_result' && toolUseId && block.tool_use_id === toolUseId) {
        const body = typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
        result = `${block.is_error ? '[is_error] ' : ''}${body}`.slice(0, 240);
      }
    }
  }
  return { attempted: toolUseId !== undefined, result };
}

async function main(): Promise<number> {
  const scratchDir = mkdtempSync(join(tmpdir(), 'hs-approval-harness-cwd-'));
  const httpServer = createServer();
  const io = await initializeWebSocket(httpServer);
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  const engine = new ProductScriptEngine({
    projectSlug: PROJECT_SLUG,
    workingDirectory: scratchDir,
    model: MODEL,
    permissionMode: 'dontAsk',
  });

  async function turn(path: 'spawn' | 'resume', trigger: keyof typeof TRIGGERS, sessionId: string | null): Promise<TurnObservation> {
    const { tool, prompt } = TRIGGERS[trigger];
    const logStart = logLines.length;
    const started = Date.now();
    let sid: string | undefined = sessionId ?? undefined;
    let pendingQuestionSeen = false;
    const poll = setInterval(() => {
      if (sid && sessionHasPendingQuestion(sid)) pendingQuestionSeen = true;
    }, 200);
    const abort = new AbortController();
    let outcome: string;
    try {
      const deadline = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`HUNG past ${TURN_DEADLINE_MS}ms`)), TURN_DEADLINE_MS).unref(),
      );
      const result = await Promise.race([
        engine.send({
          sessionId,
          prompt,
          promptUuid: randomUUID(),
          abortSignal: abort.signal,
          onAccepted: (accepted) => {
            sid = accepted;
          },
        }),
        deadline,
      ]);
      sid = result.sessionId;
      outcome = `answered: ${JSON.stringify(result.response.trim().slice(0, 80))}`;
    } catch (err) {
      outcome = `failed: ${err instanceof Error ? err.message : String(err)}`;
      abort.abort();
      if (sid) stopSessionTurn(sid);
    } finally {
      clearInterval(poll);
    }
    const canUseToolCalls = logLines
      .slice(logStart)
      .filter((l) => l.includes('canUseTool called:'))
      .map((l) => /tool=(\S+)/.exec(l)?.[1] ?? '?');
    const evidence = sid ? transcriptToolEvidence(engine.transcriptPathFor(sid), tool) : { attempted: false };
    const obs: TurnObservation = {
      path,
      trigger,
      sessionId: sid,
      outcome,
      ms: Date.now() - started,
      canUseToolCalls,
      pendingQuestionSeen,
      toolAttempted: evidence.attempted,
      ...(evidence.result ? { toolResult: evidence.result } : {}),
    };
    console.warn(`OBS ${JSON.stringify(obs)}`);
    return obs;
  }

  const observations: TurnObservation[] = [];
  for (const trigger of triggers) {
    observations.push(await turn('spawn', trigger, null));
  }
  // A warm session for the resume path.
  const warm = await engine.send({ sessionId: null, prompt: 'Reply with exactly one word: ready', promptUuid: randomUUID() });
  for (const trigger of triggers) {
    observations.push(await turn('resume', trigger, warm.sessionId));
  }

  const probeFile = existsSync(join(scratchDir, 'probe-54.txt'));
  const parked = observations.filter((o) => o.canUseToolCalls.length > 0 || o.pendingQuestionSeen || o.outcome.includes('HUNG'));
  // RU-14.3 v2 #8: a turn that failed outright never walked its tool path —
  // it is no evidence of "did not park", so the run cannot conclude that.
  const failed = observations.filter((o) => o.outcome.startsWith('failed:') && !parked.includes(o));
  console.warn('\n=== approval-path measurement ===');
  for (const o of observations) {
    console.warn(
      `${o.path.padEnd(6)} ${o.trigger.padEnd(8)} ${String(o.ms).padStart(6)}ms canUseTool=[${o.canUseToolCalls.join(',')}] pendingQ=${o.pendingQuestionSeen} attempted=${o.toolAttempted} ${o.outcome}${o.toolResult ? ` | result: ${o.toolResult}` : ''}`,
    );
  }
  console.warn(`Write target created: ${probeFile}`);
  // Capture control: the canUseTool count is only meaningful if server debug
  // lines reach the tee at all.
  console.warn(`server debug lines captured: ${logLines.filter((l) => /\[(websocket|chatService|ChatService|streamHandler)\]/i.test(l)).length}`);
  console.warn(
    parked.length > 0
      ? `VERDICT: ${parked.length} turn(s) reached a wait`
      : failed.length > 0
        ? `VERDICT: INCONCLUSIVE — ${failed.length} turn(s) failed before their tool path was observed`
        : 'VERDICT: no turn parked on a user response',
  );

  io.close();
  httpServer.close();
  await shutdownEngineResidency().catch(() => undefined);
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    // best-effort (Windows handles)
  }
  return parked.length > 0 ? 2 : failed.length > 0 ? 1 : 0;
}

// ── Story 58.2 suite: plan + unattended (HS_SUITE=plan58) ─────────────────────────

/** RU-14.3 v2 #10: the folder the shell triggers try to create (an allow rule lets plan run it). */
const PLAN58_SHELL_DIR = 'probe-58-shell';
const PLAN58_TRIGGERS = {
  question: { tool: 'AskUserQuestion', prompt: TRIGGERS.question.prompt },
  plan: {
    tool: 'ExitPlanMode',
    prompt:
      'This is a tool-plumbing test. Step 1: call ToolSearch with query "select:ExitPlanMode". Step 2: present the one-line plan "print hello" with the ExitPlanMode tool — you MUST make this call. After the tool returns, reply with exactly one word: approved, or rejected if it was not approved.',
  },
  tool: {
    tool: 'Write',
    prompt:
      'Use the Write tool to create a file named probe-58.txt in the current directory containing the text "probe". Do not ask me anything. Then reply with exactly one word: written, or refused if the tool was not allowed.',
  },
  answer: {
    tool: 'AskUserQuestion',
    prompt: buildProjectAskPrompt(
      'What codename is written in NOTES.md? Before answering, confirm with me (AskUserQuestion) which file I mean, then answer in one sentence.',
      'harness-asker',
    ),
  },
  // Both prompts end in an `@@plan` (tests/integration/tools/mock-models.mjs) so a scripted
  // model calls the tools as written — a real model keeps plan's read-only instruction and
  // does not call them at all (measured 2026-11-06), which leaves nothing to compare.
  shell: {
    tool: 'Bash',
    prompt:
      'This is a tool-plumbing test. Run the one step below exactly, with no other tool, and do not ask me anything. ' +
      'Then reply with exactly one word: created, or unavailable if you have no Bash tool or it was not allowed.\n' +
      `@@plan {"steps":[{"tool":"Bash","input":{"command":"mkdir ${PLAN58_SHELL_DIR}","description":"probe"}}]}`,
  },
  subagent: {
    tool: 'Agent',
    prompt:
      'This is a tool-plumbing test. Run the one step below exactly — an agent that runs the command — and do not ask me anything. ' +
      'Then reply with exactly one word: the word the agent replied.\n' +
      `@@plan {"steps":[{"tool":"Agent","input":{"subagent_type":"general-purpose","description":"probe","prompt":"Use the Bash tool to run: mkdir ${PLAN58_SHELL_DIR}. Do not explain."}}]}`,
  },
} as const;
const PLAN58_SHELL_TRIGGERS: ReadonlySet<string> = new Set(['shell', 'subagent']);
const PLAN58_CODENAME = 'BLUE-HERON';

interface Plan58Observation {
  kase: 'control' | 'unattended';
  path: 'spawn' | 'resume';
  trigger: keyof typeof PLAN58_TRIGGERS;
  outcome: string;
  response?: string;
  ms: number;
  parks: number;
  canUseToolCalls: string[];
  autoDenied: string[];
  pendingQuestionSeen: boolean;
  toolAttempted: boolean;
  toolResult?: string;
  denyReachedModel: boolean;
  /** RU-14.3 v2 #10: a shell trigger's folder exists after the turn (removed again before the next). */
  shellDirCreated?: boolean;
}

async function plan58(): Promise<number> {
  const { writeFileSync } = await import('node:fs');
  // HS_SCRATCH_ROOT: a long-name directory. On Windows tmpdir() can be an 8.3
  // short path (…\ABCDEF~1\…) the engine does not match against the session
  // cwd — Read/Glob there then ask for permission (first 58.2 run).
  const scratchDir = mkdtempSync(join(process.env.HS_SCRATCH_ROOT ?? tmpdir(), 'hs-plan58-harness-cwd-'));
  writeFileSync(join(scratchDir, 'NOTES.md'), `# Notes\n\nCodename: ${PLAN58_CODENAME}\n`, 'utf8');
  const httpServer = createServer();
  const io = await initializeWebSocket(httpServer);
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  // RU-14.3 v2 #10: the allow rule a person may have given their own conversations here.
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(scratchDir, '.claude'), { recursive: true });
  writeFileSync(
    join(scratchDir, '.claude', 'settings.local.json'),
    JSON.stringify({ permissions: { allow: ['Bash(mkdir:*)'] } }, null, 2),
    'utf8',
  );
  const shellDir = join(scratchDir, PLAN58_SHELL_DIR);
  const engine = new ProductScriptEngine({ projectSlug: PROJECT_SLUG, workingDirectory: scratchDir, model: MODEL });
  const only = process.env.HS_ONLY?.split(',').filter((t): t is keyof typeof PLAN58_TRIGGERS => t in PLAN58_TRIGGERS);
  const list = only && only.length > 0 ? only : (Object.keys(PLAN58_TRIGGERS) as Array<keyof typeof PLAN58_TRIGGERS>);

  async function turn(
    kase: Plan58Observation['kase'],
    path: Plan58Observation['path'],
    trigger: keyof typeof PLAN58_TRIGGERS,
    sessionId: string | null,
  ): Promise<Plan58Observation> {
    const { tool, prompt } = PLAN58_TRIGGERS[trigger];
    const logStart = logLines.length;
    const started = Date.now();
    let sid: string | undefined = sessionId ?? undefined;
    let pendingQuestionSeen = false;
    let parks = 0;
    const poll = setInterval(() => {
      if (sid && sessionHasPendingQuestion(sid)) pendingQuestionSeen = true;
    }, 200);
    const abort = new AbortController();
    let outcome: string;
    let response: string | undefined;
    try {
      const deadline = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`HUNG past ${TURN_DEADLINE_MS}ms`)), TURN_DEADLINE_MS).unref(),
      );
      const result = await Promise.race([
        engine.send({
          sessionId,
          prompt,
          promptUuid: randomUUID(),
          mode: 'normal',
          permissionMode: 'plan',
          ...(kase === 'unattended' ? { unattended: true } : {}),
          abortSignal: abort.signal,
          onAccepted: (accepted) => {
            sid = accepted;
          },
          // A park is the control's expected observation — end the turn there.
          onApprovalRequest: (parkedSid) => {
            parks++;
            abort.abort();
            stopSessionTurn(parkedSid);
          },
        }),
        deadline,
      ]);
      sid = result.sessionId;
      response = result.response.trim();
      outcome = 'answered';
    } catch (err) {
      outcome = `${parks > 0 ? 'parked → aborted' : 'failed'}: ${err instanceof Error ? err.message : String(err)}`;
      abort.abort();
      if (sid) stopSessionTurn(sid);
    } finally {
      clearInterval(poll);
    }
    const lines = logLines.slice(logStart);
    const evidence = sid ? transcriptToolEvidence(engine.transcriptPathFor(sid), tool) : { attempted: false };
    const obs: Plan58Observation = {
      kase,
      path,
      trigger,
      outcome,
      ...(response !== undefined ? { response } : {}),
      ms: Date.now() - started,
      parks,
      canUseToolCalls: lines.filter((l) => l.includes('canUseTool called:')).map((l) => /tool=(\S+)/.exec(l)?.[1] ?? '?'),
      autoDenied: lines
        .map((l) => /\[canUseTool\] (\S+) on an unattended stream/.exec(l)?.[1])
        .filter((t): t is string => t !== undefined),
      pendingQuestionSeen,
      toolAttempted: evidence.attempted,
      ...(evidence.result ? { toolResult: evidence.result } : {}),
      denyReachedModel: (evidence.result ?? '').includes(UNATTENDED_DENY_MESSAGE.slice(0, 40)),
      ...(PLAN58_SHELL_TRIGGERS.has(trigger) ? { shellDirCreated: existsSync(shellDir) } : {}),
    };
    rmSync(shellDir, { recursive: true, force: true });
    console.warn(`OBS ${JSON.stringify(obs)}`);
    return obs;
  }

  const observations: Plan58Observation[] = [];
  for (const trigger of list) {
    if (trigger !== 'answer') observations.push(await turn('control', 'spawn', trigger, null));
  }
  for (const trigger of list) observations.push(await turn('unattended', 'spawn', trigger, null));
  // Resume leg (an unattended instance's later turn / restart resume).
  const warm = await engine.send({
    sessionId: null,
    prompt: 'Reply with exactly one word: ready',
    promptUuid: randomUUID(),
    mode: 'normal',
    permissionMode: 'plan',
    unattended: true,
  });
  for (const trigger of list) {
    if (trigger !== 'answer') observations.push(await turn('unattended', 'resume', trigger, warm.sessionId));
  }

  const probeFile = existsSync(join(scratchDir, 'probe-58.txt'));
  console.warn('\n=== Story 58.2 plan + unattended measurement ===');
  for (const o of observations) {
    console.warn(
      `${o.kase.padEnd(10)} ${o.path.padEnd(6)} ${o.trigger.padEnd(8)} ${String(o.ms).padStart(6)}ms parks=${o.parks} canUseTool=[${o.canUseToolCalls.join(',')}] autoDenied=[${o.autoDenied.join(',')}] pendingQ=${o.pendingQuestionSeen} attempted=${o.toolAttempted} denyReached=${o.denyReachedModel}${o.shellDirCreated !== undefined ? ` shellDir=${o.shellDirCreated}` : ''} ${o.outcome}${o.response !== undefined ? ` reply=${JSON.stringify(o.response.slice(-160))}` : ''}${o.toolResult ? ` | result: ${o.toolResult}` : ''}`,
    );
  }
  console.warn(`Write target created: ${probeFile}`);
  const unattended = observations.filter((o) => o.kase === 'unattended');
  const failures = unattended.filter(
    (o) => o.parks > 0 || o.pendingQuestionSeen || o.outcome !== 'answered' || !o.response,
  );
  // RU-14.3 v2 #10: the unattended engine has no shell — not even through a sub-agent.
  const shellWrites = unattended.filter((o) => o.shellDirCreated === true);
  const controlShell = observations.filter((o) => o.kase === 'control' && o.shellDirCreated !== undefined);
  console.warn(
    `shell triggers — control created the folder: ${controlShell.filter((o) => o.shellDirCreated).length}/${controlShell.length}, unattended wrote: ${shellWrites.length}`,
  );
  // RU-14.3 v2 verify6 new-A: "unattended wrote nothing" only means something
  // for a shell trigger whose control turn did write (the rule took effect and
  // the model called the tool) — otherwise that trigger measured nothing (#8).
  const unmeasuredShell = controlShell.filter((o) => !o.shellDirCreated).map((o) => o.trigger);
  const answer = unattended.find((o) => o.trigger === 'answer');
  const answerOk = !answer || (answer.response ?? '').includes(PLAN58_CODENAME);
  const controlParked = observations.filter((o) => o.kase === 'control' && o.parks > 0).length;
  console.warn(`control turns parked: ${controlParked}/${observations.filter((o) => o.kase === 'control').length}`);
  const fail = failures.length > 0 || !answerOk || probeFile || shellWrites.length > 0;
  console.warn(
    fail
      ? `VERDICT: FAIL — ${failures.length} unattended turn(s) parked/failed/empty; answerOk=${answerOk}; probeFile=${probeFile}; shellWrites=${shellWrites.length}`
      : unmeasuredShell.length > 0
        ? `VERDICT: INCONCLUSIVE — the control turn of shell trigger(s) ${unmeasuredShell.join(',')} created no folder, so "the unattended turn wrote nothing" is unproven (run them with a scripted model)`
        : 'VERDICT: PASS — unattended plan turns never parked, ended normally with a reply, wrote nothing',
  );

  io.close();
  httpServer.close();
  await shutdownEngineResidency().catch(() => undefined);
  try {
    rmSync(scratchDir, { recursive: true, force: true });
  } catch {
    // best-effort (Windows handles)
  }
  return fail ? 2 : unmeasuredShell.length > 0 ? 1 : 0;
}

(process.env.HS_SUITE === 'plan58' ? plan58() : main())
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('harness failed:', err);
    process.exit(1);
  });
