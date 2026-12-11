/**
 * SR-B 1회차 verdict 수정 회귀 — 러너 코어 축 (2026-09-30).
 *  · #8 — 서버 전역 컨테이너 상한이 ROOT launch(start/resume)에도 적용된다
 *  · #5 — 재개의 error-paused→running 전이가 영속 통지 시점의 동기 판독자
 *    (한도 관측기 류)에게 보인다 — launch 가 메모리 상태를 영속 직전에 올린다
 *  · RU-05 #10 — 레지스트리 프로젝트 키가 projectSlugKey 로 접힌다
 *    (Windows 드라이브 문자 대소문자 불일치가 인스턴스 목록을 가르지 않는다)
 */
import { describe, expect, it } from 'vitest';
import { setCheckpointStateNotifier } from '../checkpointStore.js';
import { SCRIPT_RUNNER_ERRORS } from '../errors.js';
import { MockScriptEngine } from '../mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { makeRunner, TEST_PROJECT, useTempHammocHome, waitFor } from './testUtils.js';

useTempHammocHome();
const LONG = 60_000;

describe('SR-B #8 — 루트 launch 의 전역 컨테이너 상한', () => {
  it('상한에 닿은 start 는 상태 변화 없이 정의된 오류로 거부된다 (대기 아님)', { timeout: LONG }, async () => {
    const { runner, store } = makeRunner('srb8-root-cap', new MockScriptEngine(), { maxLiveContainers: 0 });
    // Promise-wrapped: the refusal may surface as a synchronous throw or a rejection.
    await expect(Promise.resolve().then(() => runner.start(`return 1;`))).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.CHILD_CAPACITY_EXCEEDED,
    });
    // Refused BEFORE any state write: no 'running' meta, no source record.
    expect(store.readMeta()?.state).not.toBe('running');
    expect(store.load().some((r) => r.type === 'source')).toBe(false);
  });
});

describe('SR-B verify 신규-3 — resume 의 상한 거부는 계약 ④ 준비 앞에서 일어난다', () => {
  it('상한 거부된 resume 는 편집 소스를 메모리에 남기지 않는다', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const failing = new MockScriptEngine({
      failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: Infinity } : undefined),
    });
    const src = `const s = await api.session(); await s.prompt('boom'); return 'done';`;
    const { runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine: failing });
    const out = await runner.start(src);
    expect(out.status).toBe('error-paused');

    const mutable = runner as unknown as { maxLiveContainers: number };
    const originalCap = mutable.maxLiveContainers;
    mutable.maxLiveContainers = 0;
    const fixed = src.replace("'boom'", "'ok'");
    await expect(Promise.resolve().then(() => runner.resume(fixed))).rejects.toMatchObject({
      code: SCRIPT_RUNNER_ERRORS.CHILD_CAPACITY_EXCEEDED,
    });

    // The refusal must leave NO memory residue: with the cap restored, a
    // source-less resume runs the PERSISTED source ('boom' → error-paused
    // again). Pre-fix, the refused edit stayed assigned in memory and this
    // resume silently ran the edited source instead (completed).
    mutable.maxLiveContainers = originalCap;
    const resumed = await runner.resume();
    expect(resumed.status).toBe('error-paused');
  });
});

describe('SR-B #5 — 재개 전이가 영속 통지의 동기 판독자에게 보인다', () => {
  it('resume 의 running 영속 통지 시점에 레지스트리 목록이 이미 running 을 답한다', { timeout: LONG }, async () => {
    const registry = new ScriptRunnerRegistry();
    const failing = new MockScriptEngine({
      failFor: (p) => (p === 'boom' ? { phase: 'after-accept', times: Infinity } : undefined),
    });
    const src = `const s = await api.session(); await s.prompt('boom'); return 'done';`;
    const { descriptor, runner } = registry.create({ projectSlug: TEST_PROJECT, source: src, engine: failing });
    const instanceId = descriptor.instanceId;
    const out = await runner.start(src);
    expect(out.status).toBe('error-paused');

    // The limit observer's exact read: on every state-persistence
    // notification, list the project and record the instance's state.
    const observed: string[] = [];
    setCheckpointStateNotifier((projectSlug) => {
      if (projectSlug !== TEST_PROJECT) return;
      const row = registry.list(TEST_PROJECT).find((d) => d.instanceId === instanceId);
      if (row) observed.push(row.state);
    });
    try {
      const resumed = await runner.resume(src.replace("'boom'", "'ok'"));
      expect(resumed.status).toBe('completed');
    } finally {
      setCheckpointStateNotifier(undefined);
    }
    // Pre-fix, the 'running' persist notified while memory still said
    // error-paused — the observer never saw the transition and its dedupe
    // swallowed the NEXT error-pause episode.
    expect(observed).toContain('running');
  });
});

describe('RU-05 #10 — 레지스트리 프로젝트 키 접기', () => {
  it.runIf(process.platform === 'win32')(
    '바인딩 케이싱(d--)과 등록 케이싱(D--)이 같은 인스턴스 집합을 본다',
    { timeout: LONG },
    async () => {
      const registry = new ScriptRunnerRegistry();
      const { descriptor, runner } = registry.create({
        projectSlug: 'D--srb10-proj',
        source: 'return 1;',
        engine: new MockScriptEngine(),
      });
      const instanceId = descriptor.instanceId;
      const done = runner.start('return 1;');
      expect(
        registry.list('d--srb10-proj').some((d) => d.instanceId === instanceId),
      ).toBe(true);
      expect(registry.describe('d--srb10-proj', instanceId)).toBeDefined();
      await done;
      expect(await waitFor(() => registry.describe('d--srb10-proj', instanceId)?.state === 'completed')).toBe(true);
    },
  );
});
