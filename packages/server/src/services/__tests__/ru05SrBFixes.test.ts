/**
 * RU-05 1회차 / SR-B 1회차 verdict 수정 회귀 (2026-09-30) — 서비스 축.
 * 근거: docs/code-review/RU-05.verdict.md · SR-B.verdict.md (오너 지시 전건 수정).
 *  · RU-05 #2 — 공유 슬러그 형태 가드가 POSIX 슬러그(선행 `-`)를 받는다
 *  · RU-05 #3 — 회수된 MCP 세션 id 는 404 (엔진 재초기화 경로)
 *  · RU-05 #4 — 기록 조회 절단이 toolResult.error·toolInput 도 덮는다
 *  · RU-05 #5 / SR-B #1·#10 — 워치 보고: 사유 절단·노트 상한·등록 모드 관통·
 *    실행 불가 지시 제거
 *  · SR-B #6/#7 — 자동 재개의 에피소드 결속 (취소 재생성 금지 · 발화 시점 검증)
 */
import { mkdtempSync, rmSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isValidProjectSlugShape } from '../../utils/claudeProjectSlug.js';
import { boundHistoryMessage } from '../hammocMcpSessionTools.js';
import { hammocMcpService } from '../hammocMcpService.js';
import { mcpSessionRegistry } from '../../utils/mcpSessionRegistry.js';
import {
  RunnerWatchService,
  RUNNER_REPORT_REASON_MAX,
  RUNNER_REPORT_NOTE_MAX,
} from '../runnerWatchService.js';
import { claimRunnerWatch, listRunnerWatches, registerRunnerWatch } from '../../utils/runnerWatchRegistry.js';
import { LimitAutoResumeService } from '../limitAutoResumeService.js';
import type { HistoryMessage, PromptScheduleEntry, UserPreferences } from '@hammoc/shared';

describe('RU-05 #2 — 프로젝트 슬러그 형태 가드 (공유 사다리)', () => {
  it('POSIX 슬러그(선행 -)와 Windows 슬러그를 모두 받는다', () => {
    expect(isValidProjectSlugShape('-home-me-my-project')).toBe(true);
    expect(isValidProjectSlugShape('D--repo-hammoc')).toBe(true);
    expect(isValidProjectSlugShape('d--repo-x')).toBe(true);
    expect(isValidProjectSlugShape('a.b_c-d')).toBe(true);
  });
  it('경로 구분자·빈 값·선행 점은 여전히 거부한다 (트래버설 규율 유지)', () => {
    expect(isValidProjectSlugShape('')).toBe(false);
    expect(isValidProjectSlugShape('a/b')).toBe(false);
    expect(isValidProjectSlugShape('a\\b')).toBe(false);
    expect(isValidProjectSlugShape('..')).toBe(false);
    expect(isValidProjectSlugShape('.hidden')).toBe(false);
    expect(isValidProjectSlugShape('has space')).toBe(false);
  });
});

describe('RU-05 #4 — 기록 조회 절단: error·toolInput 포함', () => {
  const base: HistoryMessage = {
    id: 'm1',
    type: 'assistant',
    content: 'short',
    timestamp: '2026-09-30T00:00:00Z',
  } as HistoryMessage;

  it('실패한 도구 결과의 error 전문이 절단·표지된다', () => {
    const message = {
      ...base,
      toolResult: { output: undefined, error: 'E'.repeat(5_000) },
    } as unknown as HistoryMessage;
    const bounded = boundHistoryMessage(message, 2_000);
    const result = bounded.toolResult as { error: string };
    expect(result.error.length).toBeLessThan(2_100);
    expect(result.error).toContain('[truncated]');
    expect(bounded.toolResultTruncated).toBe(true);
  });

  it('도구 입력의 대형 문자열 값(Write 파일 전문 류)이 절단·표지된다', () => {
    const message = {
      ...base,
      toolInput: { file_path: '/x', content: 'C'.repeat(5_000) },
    } as unknown as HistoryMessage;
    const bounded = boundHistoryMessage(message, 2_000);
    const input = bounded.toolInput as { file_path: string; content: string };
    expect(input.file_path).toBe('/x');
    expect(input.content.length).toBeLessThan(2_100);
    expect(bounded.toolInputTruncated).toBe(true);
  });

  it('중첩 배열·객체 안의 대형 문자열(chain_push prompts[] 류)도 절단·표지된다 (검증 라운드 잔여)', () => {
    const message = {
      ...base,
      toolInput: {
        sessionId: 's-1',
        prompts: ['short', 'P'.repeat(5_000)],
        nested: { blocks: [{ type: 'text', text: 'T'.repeat(5_000) }] },
      },
    } as unknown as HistoryMessage;
    const bounded = boundHistoryMessage(message, 2_000);
    const input = bounded.toolInput as {
      sessionId: string;
      prompts: string[];
      nested: { blocks: Array<{ type: string; text: string }> };
    };
    expect(input.sessionId).toBe('s-1');
    expect(input.prompts[0]).toBe('short');
    expect(input.prompts[1].length).toBeLessThan(2_100);
    expect(input.prompts[1]).toContain('[truncated]');
    expect(input.nested.blocks[0].text.length).toBeLessThan(2_100);
    expect(bounded.toolInputTruncated).toBe(true);
  });

  it('한도 이하 필드는 그대로 통과한다 (회귀 0)', () => {
    const message = {
      ...base,
      toolResult: { output: 'ok', error: 'small' },
      toolInput: { a: 'b' },
    } as unknown as HistoryMessage;
    const bounded = boundHistoryMessage(message, 2_000);
    expect(bounded.toolResultTruncated).toBeUndefined();
    expect(bounded.toolInputTruncated).toBeUndefined();
    expect((bounded.toolInput as { a: string }).a).toBe('b');
  });
});

describe('RU-05 #3 — 회수된 MCP 세션 id 는 404 (엔진 재초기화 신호)', () => {
  function fakeRes() {
    const out: { status?: number; body?: unknown } = {};
    return {
      capture: out,
      status(code: number) {
        out.status = code;
        return this;
      },
      json(body: unknown) {
        out.body = body;
        return this;
      },
    };
  }
  function fakeReq(headers: Record<string, string>, body: unknown) {
    return {
      headers,
      method: 'POST',
      body,
      ip: '127.0.0.1',
      socket: { remoteAddress: '127.0.0.1' },
    };
  }

  it('알 수 없는(회수된) 세션 id → 404 + 재초기화 안내; sid 없는 비-initialize → 400', async () => {
    const token = mcpSessionRegistry.issueForSession('ru05-mcp-sess', {
      projectSlug: 'proj',
      projectPath: '/abs/proj',
    });
    const call = { jsonrpc: '2.0', method: 'tools/list', id: 1 };

    const swept = fakeRes();
    await hammocMcpService.handleRequest(
      fakeReq({ authorization: `Bearer ${token}`, 'mcp-session-id': 'ghost-sid-123' }, call) as never,
      swept as never,
    );
    // 404 는 엔진 만료 판정식의 무조건 재초기화 분기다 (400 + 비매칭 문구가
    // RU-05 #3 의 영구 실패 원인이었다).
    expect(swept.capture.status).toBe(404);
    expect(JSON.stringify(swept.capture.body)).toMatch(/re-initialize/);

    const noSid = fakeRes();
    await hammocMcpService.handleRequest(
      fakeReq({ authorization: `Bearer ${token}` }, call) as never,
      noSid as never,
    );
    expect(noSid.capture.status).toBe(400);
  });
});

describe('RU-05 #5 / SR-B #1·#10 — 러너 워치 보고', () => {
  afterEach(() => {
    // Drain any watch this suite registered.
    for (const entry of listRunnerWatches()) claimRunnerWatch(entry.id);
  });

  function serviceWith(reason: string | undefined) {
    return new RunnerWatchService({
      listInstances: () => [
        { instanceId: 'i1', displayName: 'x #1', state: 'error-paused', ...(reason !== undefined ? { stateReason: reason } : {}) },
      ],
      readFinalValue: () => ({ has: false }),
    });
  }

  it('사유가 상한으로 절단되고 노트 전체가 하드 상한 아래다 (#5)', () => {
    const svc = serviceWith('R'.repeat(200_000));
    const pushed: Array<{ note: string; mode?: string }> = [];
    svc.setChainPusher((_s, note, _w, mode) => {
      pushed.push({ note, mode });
      return { ok: true };
    });
    const reg = registerRunnerWatch({
      registrantSessionId: 'sess-r',
      projectSlug: 'proj',
      workingDirectory: '/abs/proj',
      targets: ['i1'],
      ttlMs: 60_000,
    });
    if (!reg.ok) throw new Error('registration failed');
    const result = svc.evaluateNow(reg.entry.id);
    expect(result.fired).toBe(true);
    expect(result.states[0].stateReason!.length).toBeLessThanOrEqual(RUNNER_REPORT_REASON_MAX + 20);
    expect(pushed[0].note.length).toBeLessThanOrEqual(RUNNER_REPORT_NOTE_MAX + 30);
    // 100k 체인 항목 한도 아래 — pushChainItems 주석의 불변식이 실재한다.
    expect(pushed[0].note.length).toBeLessThan(100_000);
  });

  it('등록 시 저장한 registrant 모드가 pusher 까지 관통한다 (SR-B #1)', () => {
    const svc = serviceWith('paused by test');
    const pushed: Array<{ mode?: string }> = [];
    svc.setChainPusher((_s, _n, _w, mode) => {
      pushed.push({ mode });
      return { ok: true };
    });
    const reg = svc.register({
      registrantSessionId: 'sess-r2',
      projectSlug: 'proj',
      workingDirectory: '/abs/proj',
      targets: ['i1'],
      ttlMs: 60_000,
      permissionMode: 'plan',
    });
    if (!reg.ok) throw new Error('registration failed');
    expect(svc.evaluateNow(reg.entry.id).fired).toBe(true);
    expect(pushed[0].mode).toBe('plan');
  });

  it('정지 보고가 MCP 에 없는 resume 을 지시하지 않는다 (SR-B #10)', () => {
    const svc = serviceWith('error');
    let note = '';
    svc.setChainPusher((_s, n) => {
      note = n;
      return { ok: true };
    });
    const reg = registerRunnerWatch({
      registrantSessionId: 'sess-r3',
      projectSlug: 'proj',
      workingDirectory: '/abs/proj',
      targets: ['i1'],
      ttlMs: 60_000,
    });
    if (!reg.ok) throw new Error('registration failed');
    expect(svc.evaluateNow(reg.entry.id).fired).toBe(true);
    // SR-B v2 #19: Story 61.8 added hammoc_runner_resume — the report names it and no
    // longer claims there is no resume tool.
    expect(note).not.toContain('NO resume tool');
    expect(note).not.toContain('no MCP resume exists');
    expect(note).toContain('resumable with hammoc_runner_resume');
    expect(note).toContain('automatic resume may already be scheduled');
    expect(note).not.toMatch(/inspect it \(hammoc_runner_status\) and resume/);
    // Verify round: the COMPLETION line regressing to the old instruction
    // ("resume/stop paused instances") must also fail this test.
    expect(note).not.toMatch(/resume\/stop paused/);
    expect(note).not.toMatch(/resume or stop paused/);
  });
});

describe('SR-B #6/#7 — 자동 재개의 에피소드 결속', () => {
  const prefs = { read: async () => ({ limitAutoResumeEnabled: true }) as unknown as UserPreferences };
  const probe = {
    getCachedResult: () => null,
    probe: async () => null,
  };
  const notify = { limitAutoResume: async () => undefined };
  const authority = {
    getLiveMode: () => undefined,
    getEffectivePermissionMode: async () => 'default' as const,
  };

  it('#6: 같은 에피소드의 취소된 예약이 있으면 재생성하지 않는다 (재시작 재관측 방어)', async () => {
    const created: unknown[] = [];
    const svc = new LimitAutoResumeService({
      prefs,
      probe,
      notify,
      authority,
      schedule: {
        create: async (input) => {
          created.push(input);
          return { ok: true, entry: { id: 'new-entry' } as unknown as PromptScheduleEntry };
        },
        list: async () => ({ entries: [], maxActiveEntries: 20 }),
        findRunnerAutoResume: async (instanceId, episode) =>
          instanceId === 'inst-1' && episode === 111 ? { id: 'old-entry', status: 'cancelled' } : undefined,
      },
      runnerEpisode: () => 111,
    });
    const decision = await svc.maybeScheduleAutoResume({
      kind: 'runner',
      provider: 'claude',
      projectSlug: 'proj',
      workingDirectory: '/abs/proj',
      instanceId: 'inst-1',
      noticeText: "You've hit your session limit · resets 5pm (Asia/Seoul)",
    });
    expect(decision.outcome).toBe('skipped-episode-settled');
    expect(created).toHaveLength(0);
  });

  it('신규-1: 이전 에피소드의 활성 예약(죽은 예약)은 취소하고 현 에피소드로 재예약한다', async () => {
    // Manual resume → immediate re-limit: the old reservation (episode 111)
    // will be refused at fire, so answering "already scheduled" left the new
    // episode (222) with no auto-resume at all.
    const created: Array<{ target: { episode?: number } }> = [];
    const cancelled: string[] = [];
    const svc = new LimitAutoResumeService({
      prefs,
      probe,
      notify,
      authority,
      schedule: {
        create: async (input) => {
          created.push(input as never);
          return { ok: true, entry: { id: 'fresh' } as unknown as PromptScheduleEntry };
        },
        list: async () =>
          ({
            entries: [
              {
                id: 'stale',
                origin: 'limit-auto-resume',
                status: 'active',
                target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-3', episode: 111 },
              },
            ],
            maxActiveEntries: 20,
          }) as never,
        findRunnerAutoResume: async () => undefined,
        cancel: async (id) => {
          cancelled.push(id);
        },
      },
      runnerEpisode: () => 222,
      now: () => Date.parse('2026-09-30T10:00:00+09:00'),
    });
    const decision = await svc.maybeScheduleAutoResume({
      kind: 'runner',
      provider: 'claude',
      projectSlug: 'proj',
      workingDirectory: '/abs/proj',
      instanceId: 'inst-3',
      noticeText: "You've hit your session limit · resets 5pm (Asia/Seoul)",
    });
    expect(cancelled).toEqual(['stale']);
    expect(decision.outcome).toBe('scheduled');
    expect(created).toHaveLength(1);
    expect(created[0].target.episode).toBe(222);
  });

  it('신규-1 회귀 0: 같은 에피소드(또는 에피소드 없는 구 레코드)의 활성 예약은 종전대로 중복 차단', async () => {
    for (const bookedEpisode of [222, undefined]) {
      const created: unknown[] = [];
      const cancelled: string[] = [];
      const svc = new LimitAutoResumeService({
        prefs,
        probe,
        notify,
        authority,
        schedule: {
          create: async (input) => {
            created.push(input);
            return { ok: true, entry: { id: 'x' } as unknown as PromptScheduleEntry };
          },
          list: async () =>
            ({
              entries: [
                {
                  id: 'live',
                  origin: 'limit-auto-resume',
                  status: 'active',
                  target: {
                    kind: 'runner-resume',
                    projectSlug: 'proj',
                    instanceId: 'inst-4',
                    ...(bookedEpisode !== undefined ? { episode: bookedEpisode } : {}),
                  },
                },
              ],
              maxActiveEntries: 20,
            }) as never,
          findRunnerAutoResume: async () => undefined,
          cancel: async (id) => {
            cancelled.push(id);
          },
        },
        runnerEpisode: () => 222,
      });
      const decision = await svc.maybeScheduleAutoResume({
        kind: 'runner',
        provider: 'claude',
        projectSlug: 'proj',
        workingDirectory: '/abs/proj',
        instanceId: 'inst-4',
        noticeText: "You've hit your session limit · resets 5pm (Asia/Seoul)",
      });
      expect(decision.outcome).toBe('already-scheduled');
      expect(cancelled).toEqual([]);
      expect(created).toHaveLength(0);
    }
  });

  it('#7 준비: 새 예약의 표적에 현재 에피소드가 실린다', async () => {
    const created: Array<{ target: { episode?: number } }> = [];
    const svc = new LimitAutoResumeService({
      prefs,
      probe: {
        getCachedResult: () => null,
        probe: async () => null,
      },
      notify,
      authority,
      schedule: {
        create: async (input) => {
          created.push(input as never);
          return { ok: true, entry: { id: 'e1' } as unknown as PromptScheduleEntry };
        },
        list: async () => ({ entries: [], maxActiveEntries: 20 }),
        findRunnerAutoResume: async () => undefined,
      },
      runnerEpisode: () => 222,
      now: () => Date.parse('2026-09-30T10:00:00+09:00'),
    });
    const decision = await svc.maybeScheduleAutoResume({
      kind: 'runner',
      provider: 'claude',
      projectSlug: 'proj',
      workingDirectory: '/abs/proj',
      instanceId: 'inst-2',
      noticeText: "You've hit your session limit · resets 5pm (Asia/Seoul)",
    });
    expect(decision.outcome).toBe('scheduled');
    expect(created[0].target.episode).toBe(222);
  });
});

describe('SR-B #7 — 발화 시점 에피소드 검증 (promptScheduleService)', () => {
  let home = '';
  let prevOverride: string | undefined;
  beforeEach(() => {
    prevOverride = process.env.HAMMOC_HOME_OVERRIDE;
    home = mkdtempSync(join(tmpdir(), 'hs-episode-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
  });
  afterEach(() => {
    if (prevOverride === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
    else process.env.HAMMOC_HOME_OVERRIDE = prevOverride;
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  it('수동 재개·재정지로 에피소드가 바뀐 인스턴스는 무인 재개하지 않는다', async () => {
    const { PromptScheduleService } = await import('../promptScheduleService.js');
    const resume = vi.fn(async () => undefined);
    const base = Date.parse('2026-09-30T10:00:00+09:00');
    let clock = base;
    const svc = new (PromptScheduleService as new (deps: unknown) => {
      create: (input: unknown) => Promise<{ ok: boolean; entry?: { id: string } }>;
      checkOnce: () => Promise<void>;
      findRunnerAutoResumeRecord: (id: string, ep: number) => Promise<{ id: string; status: string } | undefined>;
    })({
      runner: {
        instanceState: () => 'error-paused',
        resume,
        instanceEpisode: () => 999, // the CURRENT pause is a different episode
      },
      // Verify round: WITHOUT the project dep, firing was refused at the
      // project-resolution step and never reached the episode branch — the
      // pre-fix code passed this test too. The companion regression-0 case
      // below shares this exact setup with episode 111, so together they pin
      // that the refusal comes from the EPISODE comparison alone.
      project: {
        resolve: async () => ({ originalPath: '/abs/proj' }),
        getEffectivePermissionMode: async () => 'default',
        getEffectiveProvider: async () => 'claude',
        getEffectiveCodexDefaults: async () => ({ approvalPolicy: 'never', sandboxPolicy: 'workspace-write' }),
      },
      now: () => clock,
    });
    const created = await svc.create({
      prompt: '',
      target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-9', episode: 111 },
      recurrence: { kind: 'once', at: base + 30_000 },
      authorityMode: 'default',
      origin: 'limit-auto-resume',
    });
    expect(created.ok).toBe(true);
    clock = base + 60_000; // past the fire time at tick
    await svc.checkOnce();
    expect(resume).not.toHaveBeenCalled();
    // The settled record is queryable by episode (the #6 guard's read) and
    // records the fire refusal.
    const record = await svc.findRunnerAutoResumeRecord('inst-9', 111);
    expect(record?.status).toBe('failed');
  });

  it('에피소드가 그대로면 종전대로 재개한다 (회귀 0)', async () => {
    const { PromptScheduleService } = await import('../promptScheduleService.js');
    const resume = vi.fn(async () => undefined);
    const base = Date.parse('2026-09-30T11:00:00+09:00');
    let clock = base;
    const svc = new (PromptScheduleService as new (deps: unknown) => {
      create: (input: unknown) => Promise<{ ok: boolean }>;
      checkOnce: () => Promise<void>;
    })({
      runner: {
        instanceState: () => 'error-paused',
        resume,
        instanceEpisode: () => 111,
      },
      project: {
        resolve: async () => ({ originalPath: '/abs/proj' }),
        getEffectivePermissionMode: async () => 'default',
        getEffectiveProvider: async () => 'claude',
        getEffectiveCodexDefaults: async () => ({ approvalPolicy: 'never', sandboxPolicy: 'workspace-write' }),
      },
      now: () => clock,
    });
    expect(
      (
        await svc.create({
          prompt: '',
          target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-10', episode: 111 },
          recurrence: { kind: 'once', at: base + 30_000 },
          authorityMode: 'default',
          origin: 'limit-auto-resume',
        })
      ).ok,
    ).toBe(true);
    clock = base + 60_000;
    await svc.checkOnce();
    expect(resume).toHaveBeenCalledTimes(1);
  });
});

describe('RU-05 #1 / SR-B #4 — 스트리밍-프로젝트 판정 본체 (검증 라운드: 본체 무테스트)', () => {
  it('running 스트림이라도 프로젝트가 다르면 거짓 (스트림 슬러그 우선)', async () => {
    const { streamBelongsToProject } = await import('../../handlers/websocket.js');
    expect(streamBelongsToProject({ status: 'running', projectSlug: 'D--proj-a' }, undefined, 'D--proj-b')).toBe(false);
    expect(streamBelongsToProject({ status: 'running', projectSlug: 'D--proj-a' }, undefined, 'D--proj-a')).toBe(true);
  });
  it('스트림 슬러그 부재 시 세션 맵 폴백, 둘 다 없으면 fail-closed 거짓', async () => {
    const { streamBelongsToProject } = await import('../../handlers/websocket.js');
    expect(streamBelongsToProject({ status: 'running' }, 'D--proj-a', 'D--proj-a')).toBe(true);
    expect(streamBelongsToProject({ status: 'running' }, 'D--proj-x', 'D--proj-a')).toBe(false);
    expect(streamBelongsToProject({ status: 'running' }, undefined, 'D--proj-a')).toBe(false);
  });
  it('running 아님·스트림 없음은 프로젝트와 무관하게 거짓', async () => {
    const { streamBelongsToProject } = await import('../../handlers/websocket.js');
    expect(streamBelongsToProject({ status: 'completed', projectSlug: 'D--proj-a' }, undefined, 'D--proj-a')).toBe(false);
    expect(streamBelongsToProject(undefined, 'D--proj-a', 'D--proj-a')).toBe(false);
  });
  it.runIf(process.platform === 'win32')('드라이브 문자 케이싱은 키 접기로 흡수된다', async () => {
    const { streamBelongsToProject } = await import('../../handlers/websocket.js');
    expect(streamBelongsToProject({ status: 'running', projectSlug: 'd--proj-a' }, undefined, 'D--proj-a')).toBe(true);
  });
});

describe('runnerInstanceEpisode — meta mtime 이 에피소드 식별자다', () => {
  it('meta 부재는 undefined, 존재하면 mtime(floored)', async () => {
    const { runnerInstanceEpisode } = await import('../../utils/runnerEpisode.js');
    const root = mkdtempSync(join(tmpdir(), 'hs-episode-meta-'));
    try {
      expect(runnerInstanceEpisode('proj', 'ghost', root)).toBeUndefined();
      const dir = join(root, 'proj', 'inst-1');
      mkdirSync(dir, { recursive: true });
      const metaPath = join(dir, 'meta.json');
      writeFileSync(metaPath, '{}', 'utf8');
      const stamp = new Date('2026-09-30T00:00:00Z');
      utimesSync(metaPath, stamp, stamp);
      expect(runnerInstanceEpisode('proj', 'inst-1', root)).toBe(Math.floor(stamp.getTime()));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
