/**
 * ISSUE-193: the methodology dashboard's "next step" and "loop" offers on the glasses — ported
 * from the G2 bridge (`bridge/src/methodology.ts`).
 *
 * The bridge dynamic-imported these judgments from a Hammoc checkout on disk (`HAMMOC_REPO`).
 * Inside the server they are plain imports of the same shared code the web dashboard uses, so
 * the glasses get the same list and the same judgment, and follow every Hammoc update:
 *   - methodologyDashboardActions / methodologyDashboardActionPlan — next steps
 *   - computeGrovespecLoopState / computeBmadLoopState — whether a loop can run
 *   - buildGrovespecNextLoopScript / buildPromptLoopSource — the runner source
 *
 * Same order as the web screen:
 *   next step: (BMad start-dev only) story status change → first message in a new session → origin
 *   loop: build the runner source and POST /runner/instances (409 when a run level is needed)
 */
import {
  buildGrovespecNextLoopScript,
  buildPromptLoopSource,
  computeBmadLoopState,
  computeGrovespecLoopState,
  methodologyDashboardActionPlan,
  methodologyDashboardActions,
  type BmadStatusResponse,
  type GrovespecAnyStatusResponse,
  type MethodologyActionArgs,
  type MethodologyActionArgSpec,
  type MethodologyDashboardAction,
  type MethodologyStatusEnvelope,
} from '@hammoc/shared';
import { createLogger } from '../../utils/logger.js';
import type { LoopOffer, NextStep, StepArg } from './protocol.js';
import type { HammocClient, MethodologyStatus } from './hammocClient.js';
import { truncateBytes } from './format.js';

const log = createLogger('g2');

const LABEL_MAX_BYTES = 63;
const DEFAULT_LOOP_MAX = 100;
/** The web dashboard's runner labels (client/src/utils/dashboardLaunches.ts). */
const LOOP_LABELS = { 'grovespec-ask': 'grovespec-next', 'grovespec-auto': 'grovespec-next-auto', 'bmad-auto': 'bmad-auto' } as const;
export type LoopId = keyof typeof LOOP_LABELS;

export interface MethodologyOffers {
  /** Next steps. Ones with judgment arguments are chosen on the glasses or answered by voice. */
  nextSteps: NextStep[];
  loops: LoopOffer[];
}

const envelopeOf = (status: MethodologyStatus) => status as unknown as MethodologyStatusEnvelope;

export class MethodologyActions {
  constructor(private readonly hammoc: HammocClient) {}

  /** The dashboard's next-step list and loop buttons. */
  async offers(slug: string, envelope: MethodologyStatus): Promise<MethodologyOffers> {
    if (envelope.methodology === 'none' || !envelope.status) return { nextSteps: [], loops: [] };

    const list = methodologyDashboardActions(envelopeOf(envelope));
    const nextSteps: NextStep[] = list.actions
      .filter((a) => a.args || a.messages?.length)
      .map((a) => ({
        id: a.id,
        label: truncateBytes(actionLabel(a), LABEL_MAX_BYTES),
        ...(a.target ? { target: String(a.target) } : {}),
        ...(a.args ? { args: a.args.map(toStepArg) } : {}),
      }));

    const loops: LoopOffer[] = [];
    let branch: string | undefined;
    if (envelope.methodology === 'grovespec') branch = computeGrovespecLoopState(envelope.status as GrovespecAnyStatusResponse).branch;
    if (envelope.methodology === 'bmad') branch = computeBmadLoopState(envelope.status as BmadStatusResponse).branch;

    if (branch === 'loop') {
      const [settings, runs] = await Promise.all([
        this.hammoc.projectSettings(slug).catch(() => null),
        this.hammoc.runnerInstances(slug).catch(() => []),
      ]);
      const max =
        (envelope.methodology === 'grovespec' ? settings?.grovespecLoopMax : settings?.bmadLoopMax) ?? DEFAULT_LOOP_MAX;
      const needsRunLevel = !['auto', 'bypassPermissions'].includes(settings?.effectivePermissionMode ?? '');
      const ids: LoopId[] = envelope.methodology === 'grovespec' ? ['grovespec-ask', 'grovespec-auto'] : ['bmad-auto'];
      for (const id of ids) {
        const running = runs.find((r) => r.label === LOOP_LABELS[id] && !['completed', 'aborted'].includes(r.state));
        loops.push({
          id,
          label: LOOP_TITLES[id],
          note: `${LOOP_NOTES[id]} · 최대 ${max}회`,
          needsRunLevel,
          ...(running ? { running: running.state } : {}),
        });
      }
    }
    return { nextSteps, loops };
  }

  /**
   * Runs a next step. Rereads the dashboard to confirm the step is still offered, changes the
   * status the way the web screen does and returns the first messages. The caller opens the
   * conversation.
   */
  async planNextStep(slug: string, actionId: string, args: Record<string, string> = {}): Promise<{ messages: string[]; label: string }> {
    const envelope = await this.hammoc.methodologyStatus(slug);
    const plan = methodologyDashboardActionPlan(envelopeOf(envelope), actionId, args as MethodologyActionArgs);
    if (!plan.ok) throw new Error(`이 작업은 지금 대시보드에 없습니다 (${plan.error})`);

    if (plan.statusChange) {
      const { storyId, from, to } = plan.statusChange;
      try {
        await this.hammoc.updateStoryStatus(slug, storyId, to, from);
      } catch (error) {
        // Someone moved the story meanwhile. Like the web screen, do not start.
        if ((error as { code?: string })?.code === 'STORY_STATUS_CONFLICT') throw new Error(`${storyId} 상태가 바뀌어서 시작하지 않았습니다`);
        // Any other failure only warns and starts, like the web screen.
        log.warn(`${storyId} status change failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { messages: plan.messages, label: actionLabel(plan.action) };
  }

  /** Starts a loop. Without a needed run level the server refuses with RUNNER_RUN_LEVEL_REQUIRED. */
  async startLoop(slug: string, id: LoopId, runLevel?: 'auto' | 'bypassPermissions'): Promise<string> {
    const settings = await this.hammoc.projectSettings(slug).catch(() => null);
    const engine = settings?.effectiveProvider;
    let source: string;
    if (id === 'bmad-auto') {
      const max = settings?.bmadLoopMax ?? DEFAULT_LOOP_MAX;
      const prompts = await this.hammoc.resolveSnippet(slug, '%bmad-auto');
      source = buildPromptLoopSource(max, prompts, engine);
    } else {
      const max = settings?.grovespecLoopMax ?? DEFAULT_LOOP_MAX;
      source = buildGrovespecNextLoopScript(id === 'grovespec-auto', max, engine);
    }
    const instance = await this.hammoc.startRunner(slug, { source, label: LOOP_LABELS[id], ...(runLevel ? { runLevel } : {}) });
    return instance.instanceId;
  }
}

export function isLoopId(value: string): value is LoopId {
  return Object.prototype.hasOwnProperty.call(LOOP_LABELS, value);
}

const LOOP_TITLES: Record<LoopId, string> = {
  'grovespec-ask': '루프: ask',
  'grovespec-auto': '루프: auto',
  'bmad-auto': '루프: auto',
};

/** The web dashboard's wording (locales nextSteps.*Loop). */
const LOOP_NOTES: Record<LoopId, string> = {
  'grovespec-ask': '내가 정할 결정마다 멈춘다',
  'grovespec-auto': '추천이 있는 결정은 스스로 내린다',
  'bmad-auto': '새 세션마다 다음 단계를 하나씩 한다',
};

/** Screen labels of judgment-argument values (matches the client ko common.json WeaveDoc wording). */
const ARG_VALUE_LABELS: Record<string, Record<string, string>> = {
  ruling: { keep: '현재값 유지', adopt: '이 값 채택', sameFact: '같은 사실', split: '분리·병합', rejectAll: '전부 기각' },
  mode: { itemized: '항목별 확인', blanket: '일괄 확인' },
  disposition: { fill: '채우기', accept: '그대로 두기' },
};

function toStepArg(a: MethodologyActionArgSpec): StepArg {
  return {
    name: a.name,
    required: a.required !== false,
    ...(a.values ? { values: a.values.map((v) => ({ value: v, label: ARG_VALUE_LABELS[a.name]?.[v] ?? v })) } : {}),
  };
}

/** Short name: first message + target. The web button titles are screen i18n and cannot be reused. */
function actionLabel(a: MethodologyDashboardAction): string {
  const msg = String(a.messages?.[0] ?? ARG_ACTION_TITLES[a.kind] ?? a.id);
  const target = a.target ? String(a.target) : '';
  const head = a.primary ? '★ ' : '';
  // A GroveSpec node's first message already holds the node id ("grovespec review TASK-52" + "TASK-52 settings layer").
  const extra = target && msg.includes(target.split(' ')[0]) ? target.split(' ').slice(1).join(' ') : target;
  return `${head}${msg}${extra ? ` · ${extra}` : ''}`;
}

/** Names of the actions whose message the judgment arguments shape. */
const ARG_ACTION_TITLES: Record<string, string> = {
  'weavedoc-conflict': '충돌 판정',
  'weavedoc-delta': '변경 기록 확인',
  'weavedoc-question': '질문 답하기',
  'weavedoc-gap': '빈틈 처리',
};
