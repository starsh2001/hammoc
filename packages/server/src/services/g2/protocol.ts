// Verbatim copy of G2-Hammoc-Plugin shared/protocol.ts (2026-12-29, plugin build v0.2.14). The glasses plugin
// imports the same file, so keep it byte-compatible: change both sides together (ISSUE-193).
/**
 * plugin ↔ bridge 메시지 형식. 두 쪽이 이 파일 하나를 같이 import한다.
 *
 * 연결: ws://<bridge>/ws?token=<BRIDGE_TOKEN>. 프레임은 모두 아래 JSON 메시지다.
 * 음성은 bridge를 거치지 않는다. plugin이 bridge에서 받은 임시 키로 Soniox에 직접 보낸다 (shared/soniox.ts).
 *
 * 화면 흐름: 홈(Hami 요약 + 프로젝트 목록) → 프로젝트 대시보드 → 대화 목록 → 대화
 */

/** plugin → bridge */
export type ClientMessage =
  /** Soniox 임시 키 하나를 달라. 답은 'stt-key'. */
  | { type: 'stt-key' }
  /** 음성 인식 한 번에 보낸 음성 바이트. 사용량(stt-usage.json)에 더한다. */
  | { type: 'stt-used'; bytes: number }
  /** 대화 화면 1쪽에서 위로 넘겼다. 앞 대화를 더 붙여 hami view를 다시 보낸다 (글이 '…'로 시작할 때만 더 있다). */
  | { type: 'more-history' }
  /**
   * 말한다. newIn이 없으면 지금 열어 둔 대화로 보내고 (작업 중이면 끼어들기), 열어 둔 대화가 없으면
   * Hami 새 대화로 보낸다. newIn이 있으면 새 대화를 연다: projectSlug가 없으면 Hami, 있으면 그 프로젝트.
   */
  | { type: 'send'; text: string; newIn?: { projectSlug?: string } }
  /** 대화 화면에서 나왔다. 그 대화에서 빠진다 (돌던 턴은 Hammoc에서 계속 돈다). */
  | { type: 'leave-conversation' }
  /** 홈 프로젝트 목록 */
  | { type: 'list-projects' }
  /** 프로젝트 대시보드 */
  | { type: 'project-dashboard'; projectSlug: string }
  /** 프로젝트 안의 대화 목록 */
  | { type: 'list-sessions'; projectSlug: string }
  /**
   * 대화를 연다. 마지막 답을 보여 주고, 이후 send는 이 대화로 간다.
   * id는 "프로젝트slug/세션id" — 목록에 없던 대화(이전·다음으로 돌아온 대화)도 열 수 있다.
   */
  | { type: 'open-session'; id: string; title?: string }
  /** 프로젝트에서 새 대화를 준비한다. 다음 send가 그 프로젝트의 새 세션을 연다 (Hami면 새 Hami 대화). */
  | { type: 'new-session'; projectSlug: string; engine?: Engine }
  /** 지금 대화의 기록 (대화 탐색) */
  | { type: 'get-history' }
  /**
   * 카드에 응답한다. response: 질문은 고른 답(여러 질문이면 질문 → 답), 계획 승인은 권한 모드,
   * run level은 'auto' | 'bypassPermissions'.
   */
  | {
      type: 'answer-decision';
      sessionId: string;
      requestId: string;
      interactionType: 'permission' | 'question' | 'confirmation';
      approved: boolean;
      response?: string | string[] | Record<string, string | string[]>;
    }
  /** Hami 알림 (아직 안 본 소식) 목록 */
  | { type: 'list-news' }
  /** 알림을 연다. 대화가 있는 알림은 그 대화가 지금 대화가 되고, 없으면 내용을 보여 준다. 읽음으로 표시한다. */
  | { type: 'open-news'; id: string }
  /** 대시보드의 다음 작업 하나를 새 대화로 시작한다. 시작하면 그 대화가 지금 대화가 된다. */
  | { type: 'run-next-step'; projectSlug: string; actionId: string; args?: Record<string, string> }
  /** 대시보드의 루프를 runner로 시작한다. 프로젝트 권한이 Auto·Bypass가 아니면 runLevel이 필요하다. */
  | { type: 'start-loop'; projectSlug: string; loopId: string; runLevel?: 'auto' | 'bypassPermissions' }
  /** 안경 전역 설정 하나를 바꾼다. value는 SETTING_OPTIONS[key]의 value 중 하나다. */
  | { type: 'set-setting'; key: SettingKey; value: string | null };

// ───────── 안경 전역 설정 ─────────
// 안경에서 보내는 모든 말에 적용한다. null("Hammoc 설정", 기본값)이면 보내지 않아서 Hammoc의 원래 설정
// (세션 → 프로젝트 → 전역)을 그대로 따른다.
// 모델·추론 레벨은 그 턴에만 쓰고 세션에 기록하지 않는다. 권한은 Hammoc이 턴이 끝날 때 세션의
// 마지막 권한 모드를 기억하므로(.hammoc/session-permissions.json), 그 세션을 웹 UI에서 열면 안경에서 고른 권한으로 열린다.

export interface GlassesSettings {
  /** Hammoc PermissionMode */
  permissionMode: string | null;
  /** Claude 모델 id 또는 별칭 */
  model: string | null;
  /** Hammoc ThinkingEffort */
  effort: string | null;
  /** 음성 요청 뒤에 "안경 화면용으로 짧게 답하라"는 안내를 붙인다 */
  voiceNote: string | null;
}

export type SettingKey = keyof GlassesSettings;

export const DEFAULT_SETTINGS: GlassesSettings = { permissionMode: null, model: null, effort: null, voiceNote: 'on' };

export const SETTING_LABELS: Record<SettingKey, string> = {
  permissionMode: '권한',
  model: '모델',
  effort: '추론 레벨',
  voiceNote: '짧게 답하기 안내',
};

export const SETTING_OPTIONS: Record<SettingKey, Array<{ value: string | null; label: string }>> = {
  permissionMode: [
    { value: null, label: 'Hammoc 설정' },
    { value: 'plan', label: 'Plan' },
    { value: 'default', label: 'Ask' },
    { value: 'acceptEdits', label: 'Edit' },
    { value: 'auto', label: 'Auto' },
    { value: 'bypassPermissions', label: 'Bypass' },
  ],
  model: [
    { value: null, label: 'Hammoc 설정' },
    { value: 'opus', label: 'Opus' },
    { value: 'sonnet', label: 'Sonnet' },
    { value: 'haiku', label: 'Haiku' },
    { value: 'claude-fable-5-2', label: 'Fable 5.2' },
  ],
  effort: [
    { value: null, label: 'Hammoc 설정' },
    { value: 'low', label: 'low' },
    { value: 'medium', label: 'medium' },
    { value: 'high', label: 'high' },
    { value: 'xhigh', label: 'xhigh' },
    { value: 'max', label: 'max' },
  ],
  voiceNote: [
    { value: 'on', label: '켬' },
    { value: null, label: '끔' },
  ],
};

export function settingLabel(key: SettingKey, value: string | null): string {
  return SETTING_OPTIONS[key].find((o) => o.value === value)?.label ?? String(value);
}

/**
 * 다음 작업의 판단 인자 (WeaveDoc 충돌 판정·변경 기록 확인·빈틈 처리·질문 답).
 * values가 있으면 그중에서 고르고, 없으면(질문 답) 말로 답한다.
 */
export interface StepArg {
  name: string;
  required: boolean;
  values?: Array<{ value: string; label: string }>;
}

/** 대시보드의 다음 작업 하나 */
export interface NextStep {
  id: string;
  label: string;
  /** 무엇에 대한 작업인지 (충돌 후보들, 질문 내용 등) */
  target?: string;
  args?: StepArg[];
}

/** 대시보드의 루프 버튼 (웹 대시보드의 GroveSpec ask/auto, BMad auto 루프). */
export interface LoopOffer {
  id: string;
  label: string;
  /** 무엇을 하는지 · 최대 반복 수 */
  note: string;
  /** 프로젝트 권한이 Auto·Bypass가 아니라 시작할 때 실행 수준을 골라야 한다 */
  needsRunLevel: boolean;
  /** 같은 루프가 이미 돌고 있으면 그 상태 (새로 시작하지 않는다) */
  running?: string;
}

/**
 * 사람의 응답을 기다리는 카드 하나 (Hammoc 선택 대기 — 모든 프로젝트).
 *   permission  도구 실행 허용/거절
 *   run-level   실행 수준을 골라 허용 (Auto / Bypass)
 *   plan        계획 승인 (승인 후 권한 모드 선택)
 *   question    Claude의 질문 카드 (AskUserQuestion)
 *   confirmation 확인 카드 (러너 재개 등)
 */
export interface DecisionCard {
  /** `${sessionId}/${requestId}` */
  key: string;
  sessionId: string;
  requestId: string;
  projectSlug: string;
  interactionType: 'permission' | 'question' | 'confirmation';
  kind: 'permission' | 'run-level' | 'plan' | 'question' | 'confirmation';
  /** 대화 이름 */
  title: string;
  /** 무엇을 묻는지 한두 줄 (도구 이름과 명령·파일 등) */
  summary: string;
  /** 앞 메시지나 계획 본문 (안경용으로 다듬음) */
  detail?: string;
  questions?: Array<{
    question: string;
    header: string;
    multiSelect: boolean;
    options: Array<{ label: string; description?: string }>;
  }>;
}

export type Engine = 'claude' | 'codex';

/** 목록 한 줄. 안경 목록 항목은 63바이트(UTF-8)까지다. */
export interface ListItem {
  id: string;
  label: string;
}

export type HammocStatus = 'connecting' | 'connected' | 'error';

/** 지금 이어 가는 대화의 상태. bridge가 상태를 들고 있고 바뀔 때마다 통째로 보낸다. */
export interface HamiView {
  /**
   * idle: 이어 가는 대화가 없다 (thread=false) / 새 대화가 준비됐지만 아직 말하지 않았다 (thread=true)
   * opening: 고른 대화를 불러오는 중
   */
  phase: 'idle' | 'opening' | 'sending' | 'working' | 'reply' | 'error';
  /** 이어 갈 대화가 정해져 있다. 다음 send가 그 대화로 간다. */
  thread: boolean;
  /** 대화 이름 ("Hami · …" 또는 "프로젝트 · 첫 질문") */
  title?: string;
  /** 대화 id (세션이 정해진 뒤) */
  sessionId?: string;
  /** 대화가 속한 프로젝트 */
  projectSlug?: string;
  /** 이번 턴의 질문 (응답 중 화면 위쪽에 보여 준다) */
  prompt?: string;
  /** sending·working: 이 턴이 시작된 시각 (epoch ms). 안경에 경과 시간을 보여 준다. */
  startedAt?: number;
  /** working: 지금 쓰는 도구 이름 */
  tool?: string;
  /** working: 끼어들기를 전달했다는 표시 같은 짧은 알림 */
  preview?: string;
  /** working: 이번 턴에 지금까지 쓴 글 (안경용으로 다듬음, 길면 앞을 자름) */
  liveText?: string;
  /** reply: 안경 화면용으로 다듬은 답 */
  reply?: string;
  /**
   * liveText·reply가 담은 대화 기록의 전체 메시지 수 (같은 쪽이 연달아 쓴 메시지는 하나로 셈).
   * 글의 앞이 잘려도('…') 대화 전체 기준이라, 안경이 "메시지 12/20"을 매길 수 있다.
   */
  messages?: number;
  /** error: 무엇이 잘못됐는지 */
  error?: string;
  /** 이 대화에 승인이나 답을 기다리는 카드가 있다 */
  needsApproval?: boolean;
}

/** bridge → plugin */
export type ServerMessage =
  | { type: 'status'; hammoc: HammocStatus; message?: string }
  /** Hami 요약을 안경 화면에 맞게 줄인 글 (홈 머리글). */
  | { type: 'summary'; text: string }
  /** 'stt-key' 요청의 답. 한 번만 쓰는 임시 키, 또는 발급 실패 이유. */
  | { type: 'stt-key'; key?: string; error?: string }
  | { type: 'hami'; view: HamiView }
  /** list-projects 응답. 실패하면 items가 비고 error가 온다. */
  | { type: 'projects'; items: ListItem[]; error?: string }
  /** project-dashboard 응답. lines는 대시보드 글 (몇 줄). */
  | {
      type: 'dashboard';
      projectSlug: string;
      name: string;
      lines: string[];
      /** Hami 대시보드 (알림 목록을 붙인다) */
      isHami?: boolean;
      /** 이 프로젝트에서 새 대화가 기본으로 쓰는 엔진 */
      defaultEngine?: Engine;
      /** 방법론(진행률·다음 작업·루프)을 아직 읽는 중 — 곧 전체가 다시 온다 */
      loading?: boolean;
      /** 다음 작업 (★ = 추천). 판단 인자가 있으면 안경에서 고르거나 말로 답한다. */
      nextSteps?: NextStep[];
      loops?: LoopOffer[];
      error?: string;
    }
  | { type: 'news'; items: ListItem[]; error?: string }
  /** 응답을 기다리는 카드 전체. 바뀔 때마다 온다. */
  | { type: 'decisions'; items: DecisionCard[] }
  /** answer-decision 결과 */
  | { type: 'decision-result'; key: string; ok: boolean; message: string }
  /** get-history 응답. 최근 것부터. */
  /**
   * 대화 기록: 최근 것부터. 같은 쪽이 연달아 쓴 메시지(도구 호출 사이의 답 등)는 하나로 합친다.
   * total은 대화 전체의 (합친) 메시지 수, ai는 답한 쪽 이름 (Claude / Codex).
   * live면 지금 답을 쓰는 중이라, 가장 최근 답(맨 앞 항목)은 아직 쓰는 중인 글이다.
   */
  | { type: 'history'; items: Array<{ role: 'user' | 'assistant'; text: string }>; total?: number; ai?: string; live?: boolean }
  /** open-news 응답. conversation이면 지금 대화로 열렸다 (hami 메시지가 뒤따른다). */
  | { type: 'news-detail'; id: string; conversation: boolean; title: string; text: string; error?: string }
  /** 한 번 알리고 마는 소식 (루프를 시작했다 등) */
  | { type: 'notice'; message: string }
  /** list-sessions 응답 */
  | { type: 'sessions'; projectSlug: string; items: ListItem[]; error?: string }
  /** Claude 구독 사용량 % (Hammoc 상태 표시줄과 같은 값). 값이 없으면 빠진다. */
  | { type: 'claude-usage'; fiveHour?: number; sevenDay?: number; fiveHourReset?: string }
  /** 음성 인식에 보낸 음성 길이 누적 (어림값, 정확한 금액은 Soniox 콘솔) */
  | { type: 'stt-usage'; seconds: number; count: number; since: string }
  /** 안경 전역 설정. 연결할 때와 바뀔 때마다 온다. */
  | { type: 'settings'; settings: GlassesSettings }
  | { type: 'error'; message: string };
