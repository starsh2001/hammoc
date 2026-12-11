import type { BackupBinaryInstallFailureReason } from './backup.js';

/**
 * CLI 상태 정보
 * @description Claude CLI의 설치 및 인증 상태를 나타냄
 */
export interface CLIStatus {
  cliInstalled: boolean;
  authenticated: boolean;
  apiKeySet: boolean;
  /**
   * 구독(OAuth) 세션의 **절대 만료 시각** (epoch ms) — 알 수 없으면 `null`/부재.
   *
   * 액세스 토큰은 몇 시간마다 조용히 갱신되지만, 그 갱신을 가능하게 하는 리프레시 토큰에는
   * 갱신으로 넘을 수 없는 절대 기한이 있다. 그 기한이 지나면 **다음 갱신 시도가 거부되고,
   * 그 순간 진행 중이던 턴이 인증 오류로 죽는다** (복구는 재로그인뿐). 대화 도중 갑작스러운
   * 실패를 막는 유일한 방법이 이 시각을 미리 알리는 것이므로 상태 축으로 노출한다.
   */
  sessionExpiresAt?: number | null;
  /**
   * 현재 액세스 토큰의 만료 시각 (epoch ms) — 알 수 없으면 `null`/부재.
   *
   * {@link sessionExpiresAt}이 지난 뒤에도 대화는 **곧바로 끊기지 않는다**: 마지막으로 받아둔
   * 액세스 토큰이 수명을 다할 때까지는 그대로 통하고, 그 시각을 넘긴 첫 갱신 시도가 거부되면서
   * 그때 진행 중이던 턴이 죽는다. 즉 이 값은 **유예가 끝나는 시각**이며, "만료됐다는데 잘 쓰고
   * 있다"는 모순처럼 보이는 상태를 설명하는 유일한 축이다.
   */
  accessTokenExpiresAt?: number | null;
  setupCommands: {
    install: string; // CLI 설치 명령어
    login: string; // 로그인 안내
    apiKey: string; // API 키 설정 방법
  };
}

/**
 * CLI 상태 API 응답
 * @description /api/cli-status 엔드포인트의 응답 형식
 * - 정상: CLIStatus 필드만 포함
 * - 에러: error 필드 추가 (CLI 실행 실패 시)
 */
export interface CLIStatusResponse extends CLIStatus {
  /** CLI 실행 실패 시에만 포함되는 에러 메시지 */
  error?: string;
}

/**
 * 기본 setupCommands 상수
 * @description 클라이언트에서 표시할 설정 안내 명령어
 */
export const DEFAULT_SETUP_COMMANDS = {
  install: 'npm install -g @anthropic-ai/claude-code',
  login: 'claude (then type /login in interactive mode)',
  apiKey: 'export ANTHROPIC_API_KEY=<your-api-key>',
} as const;

/**
 * Claude engine availability predicate (Epic 44, Story 44.4) — THE single
 * source every gate derives from: the EngineSelector card gate, the chat:send
 * pre-block, the default-provider seed, the settings-section gates, and the
 * onboarding hub all share this one expression (one truth, two gates).
 *
 * `cliInstalled` deliberately does NOT participate: engine spawn is served by
 * the bundled SDK binary (always present in node_modules), so whether the
 * standard `claude` CLI is installed is a diagnostics/guidance axis, not an
 * availability axis (the onboarding hub's install-agnostic pin, Story 44.1).
 *
 * This is an EXISTENCE judgment — credentials file present ∨ API key set —
 * not a token-validity check. An expired token passes the gate and surfaces
 * through the existing runtime domain-error path (Story 44.4 AC5 boundary).
 */
export function isClaudeAvailable(
  status: Pick<CLIStatus, 'authenticated' | 'apiKeySet'>,
): boolean {
  return status.authenticated || status.apiKeySet;
}

/**
 * 구독 세션 만료까지 남은 여유의 단계 구분.
 *
 * `isClaudeAvailable`이 **존재** 판정이라면 이쪽은 **잔여 수명** 판정이다. 둘은 독립적이다:
 * 만료 직전에도 자격증명은 존재하므로 가용성 게이트는 통과하고, 그래서 대화 중에 갑자기
 * 터진다. 경고 임계값은 "적어도 한 작업 세션 앞서 알린다"를 기준으로 잡았다.
 */
export type SessionExpiryLevel = 'none' | 'soon' | 'imminent' | 'expired';

/** 3일 — 재로그인을 미리 계획할 수 있는 여유. */
export const SESSION_EXPIRY_SOON_MS = 72 * 60 * 60 * 1000;
/** 12시간 — 지금 진행 중인 작업이 벽에 부딪힐 수 있는 구간. */
export const SESSION_EXPIRY_IMMINENT_MS = 12 * 60 * 60 * 1000;

/**
 * {@link CLIStatus.sessionExpiresAt}을 경고 단계로 환산한다 (순수 함수 — 서버/클라이언트 공용).
 * 값이 없으면 `'none'`: 모른다는 것을 임박으로 과장하지 않는다.
 */
export function sessionExpiryLevel(
  sessionExpiresAt: number | null | undefined,
  now: number = Date.now(),
): SessionExpiryLevel {
  if (typeof sessionExpiresAt !== 'number' || sessionExpiresAt <= 0) return 'none';
  const remaining = sessionExpiresAt - now;
  if (remaining <= 0) return 'expired';
  if (remaining <= SESSION_EXPIRY_IMMINENT_MS) return 'imminent';
  if (remaining <= SESSION_EXPIRY_SOON_MS) return 'soon';
  return 'none';
}

/**
 * Codex CLI 상태 정보 (Epic 41, Story 41.3)
 * @description OpenAI Codex CLI의 설치 및 인증 상태 — Claude {@link CLIStatus}와
 * 같은 도메인(CLI 헬스 프로브)이지만 별도 타입 (필드 구성이 다름: API 키 축 없음,
 * ChatGPT 구독 OAuth가 기본 — codex-upstream-contract.md AC4/AC5).
 */
export interface CodexStatus {
  cliInstalled: boolean;
  authenticated: boolean;
  /** `codex --version` 출력 (예: "codex-cli 0.107.0") — 설치된 경우에만 */
  version?: string;
  /**
   * 인증 모드 (Story 41.6) — `~/.codex/auth.json`의 `auth_mode`. `authenticated:true`일 때만.
   *
   * Billing honesty rule: `'apikey'`는 Codex가 **ChatGPT 구독이 아닌 API 크레딧**으로
   * 과금된다는 뜻이다 (에픽 동기와 정반대 풀 — codex-upstream-contract.md AC4/AC5).
   * UI는 이 모드를 앰버 경고로 명시해야 하며, 절대 기본 경로로 안내하지 않는다.
   */
  authMode?: 'chatgpt' | 'apikey';
  /**
   * 계정 신원 (Story 41.6) — auth.json `tokens.id_token` JWT payload의 표시 전용 디코드
   * (서명 검증 없음, 토큰 갱신/회전 없음). `authenticated:true`이고 클레임이 읽힐 때만.
   * 클레임 키는 41.6 프로브 [observed]: `email` + `https://api.openai.com/auth.chatgpt_plan_type`.
   */
  account?: {
    email?: string;
    /** ChatGPT 플랜 (예: "plus", "pro") — 캐시된 토큰 유래라 라이브 값과 다를 수 있음 */
    planType?: string;
  };
  /**
   * Hammoc 이 검증해 고정한 Codex 버전 (Story BS-41) — 관리 사본(`~/.hammoc/bin/codex/<버전>/`)만
   * 실행되므로 `version` 은 설치돼 있는 한 항상 이 버전이다. PATH·npm 전역의 codex 는 쓰지 않는다.
   */
  pinnedVersion: string;
  /** 이 플랫폼용 고정 버전 배포본이 있는지 — false 면 [설치] 대신 미지원 안내 (Story BS-41 AC6) */
  platformSupported: boolean;
  /** 관리 사본 설치 진행 상태 (Story BS-41) — 설치 중이면 `cliInstalled:false` + 진행 단계 */
  install: CodexInstallState;
}

/**
 * Codex 관리 사본 설치 단계 (Story BS-41). `idle` = 진행 중인 설치 없음(설치 완료 포함),
 * `failed` = 마지막 설치가 `reason` 으로 실패 — 사용자가 [설치]로 다시 시도한다.
 */
export type CodexInstallPhase = 'idle' | 'downloading' | 'verifying' | 'extracting' | 'failed';

/** 실패 사유는 restic·rclone 관리형 설치와 같은 네 값 — 화면 문구도 같은 뜻으로 쓴다. */
export type CodexInstallFailureReason = BackupBinaryInstallFailureReason;

export interface CodexInstallState {
  phase: CodexInstallPhase;
  /** 내려받은 바이트 — `downloading` 이후 */
  receivedBytes?: number;
  /** 전체 바이트 (응답 `content-length`) — 서버가 알려 줄 때만 */
  totalBytes?: number;
  /** `failed` 일 때만 */
  reason?: CodexInstallFailureReason;
  /** 짧은 진단(HTTP 상태, fs 오류 코드) — 스택·비밀 없음 */
  errorMessage?: string;
}

/** 설치가 진행 중인 단계인지 — "준비 중" 표시와 송신 차단 문구가 이 판정 하나를 쓴다. */
export function isCodexInstallActive(state: CodexInstallState | undefined): boolean {
  return state?.phase === 'downloading' || state?.phase === 'verifying' || state?.phase === 'extracting';
}

/**
 * Codex CLI 상태 API 응답
 * @description GET /api/codex-status 엔드포인트의 응답 형식
 * - 정상: CodexStatus 필드만 포함
 * - 에러: error 필드 추가 (프로브 실행 실패 시 — HTTP 200 유지, cliInstalled:false)
 */
export interface CodexStatusResponse extends CodexStatus {
  /** 프로브 실행 실패 시에만 포함되는 에러 메시지 */
  error?: string;
}

/**
 * Codex 모델 항목 (Epic 41, Story 41.4)
 * @description `codex app-server`의 `model/list` 응답 Model에서 셀렉터가 쓰는
 * 필드만 추린 투영. 전체 스키마(41.4 프로브 [observed]):
 * `{id, model, displayName, description, hidden, isDefault, defaultReasoningEffort,
 * supportedReasoningEfforts[], inputModalities[]}` — effort 축은 BS-13에서 노출
 * (2026-07-17 스파이크로 `turn/start.effort` 유효성 실측, 41.3의 이연 해제).
 * 원본 `supportedReasoningEfforts`는 `{reasoningEffort, description}` 객체 배열
 * (ReasoningEffortOption) — 투영은 레벨 문자열만 카탈로그 순서대로 추린다.
 *
 * 주의: `model/list` 원본 응답은 번들 정적 카탈로그와 계정 인증 원격 목록의
 * **병합**이라 그대로는 계정 allow-list 를 반영하지 않는다 (측정 2026-07-16:
 * ChatGPT 계정에서 거부되는 `gpt-5.3-codex`가 `isDefault:true`로 등장). 서버가
 * ChatGPT 인증일 때 `~/.codex/models_cache.json`(계정·롤아웃 기준 원격 목록,
 * 공식 문서 안내 파일)과 교차해 번들 잔재를 걸러낸다 — codexCliService
 * `filterToAccountModels` (불확실 경로는 전부 fail-open = 원본 유지). Default
 * (config) 경로의 계정 거부는 여전히 turn 시점 에러로 표면화된다 (41.3 이중
 * 디코딩 에러 경로 + codexModelRejectedHint).
 */
export interface CodexModelEntry {
  /** 모델 식별자 — `turn/start.model` 파라미터에 그대로 전달하는 값 */
  id: string;
  /** 표시 이름 (예: "GPT-5.4") */
  displayName: string;
  /** 모델 설명 (셀렉터 툴팁/보조 텍스트용) */
  description?: string;
  /** Codex config 기본 모델 여부 */
  isDefault?: boolean;
  /**
   * 이 모델이 광고하는 추론 레벨 문자열 목록 — 카탈로그 순서 유지 (BS-13).
   * 열린 어휘(닫힌 union 금지): 레벨 집합은 모델·계정·롤아웃에 따라 다르고
   * (`max`/`ultra`는 5.6 세대에서 등장), 프로토콜 타입 자체가 open string이다.
   * 구 CLI 등 레벨 데이터가 없으면 필드 자체를 생략한다.
   */
  supportedReasoningEfforts?: string[];
  /** 이 모델의 기본 추론 레벨 (셀렉터의 muted 기본 표시용, BS-13) */
  defaultReasoningEffort?: string;
  /**
   * 이 모델이 광고하는 속도 등급 목록 — 카탈로그 순서 유지 (BS-31, `model/list`
   * `serviceTiers`). 열린 어휘: `id`가 `turn/start.serviceTierForTurn`에 그대로
   * 전달되는 값(예: `priority`)이고, `name`/`description`은 표시 전용 업스트림
   * 원문(예: "Fast" / "2x speed, increased usage" — 배율은 모델마다 다름).
   * 등급 데이터가 없으면 필드 자체를 생략한다.
   */
  serviceTiers?: CodexServiceTierOption[];
}

/** Codex 속도 등급 카탈로그 항목 (BS-31) — {@link CodexModelEntry.serviceTiers} 원소. */
export interface CodexServiceTierOption {
  /** 전송 값 (`serviceTierForTurn`) — 카탈로그 id만 유효 (별칭 `fast`는 업스트림이 조용히 버림) */
  id: string;
  /** 표시 이름 (번역하지 않는 업스트림 원문) */
  name: string;
  /** 보조 설명 (번역하지 않는 업스트림 원문) */
  description?: string;
}

/**
 * Codex 모델 목록 API 응답 (Epic 41, Story 41.4)
 * @description GET /api/codex-models 응답 형식. 실패 시에도 HTTP 200 +
 * `error` + 빈 `models` (graceful shape — /api/codex-status와 동일 관례).
 * 빈 목록이면 클라이언트는 "Default (Codex config)" 단독 폴백으로 렌더한다.
 */
export interface CodexModelsResponse {
  /** 선택 메뉴용 목록 — 카탈로그의 숨김 모델은 빠진다 */
  models: CodexModelEntry[];
  /**
   * 카탈로그의 숨김 모델 (RU-08 v2 verify20 신규-A) — 메뉴에는 내보이지 않지만 Codex
   * config `model` 이 가리킬 수 있어, 실행 중인 모델의 레벨·속도 등급을 찾을 때는
   * `models` 와 함께 본다 (엔진은 숨김 포함 카탈로그로 등급 광고를 판정한다).
   * 계정 필터·config 기본 표시 규칙은 `models` 와 같다. 조회 실패 시 생략.
   */
  hiddenModels?: CodexModelEntry[];
  /**
   * Codex config 의 `model` 값 그대로 (RU-08 v2 #32) — 모델을 보내지 않은 턴이 실제로
   * 돌 모델. 카탈로그 안이든 밖이든(사용자 정의 공급자 모델) 싣는다 — 밖이면 어느
   * 항목에도 `isDefault` 가 붙지 않으므로, 첫 턴 전 선택기가 "카탈로그 밖" 을 알 수
   * 있는 유일한 근거다. config 에 `model` 이 없거나 읽기에 실패하면 생략(그때 Codex 는
   * 카탈로그의 `isDefault` 항목으로 돈다). 요청에 `projectSlug` 가 있으면 그 프로젝트
   * 폴더 기준 설정(신뢰한 프로젝트의 `.codex/config.toml` 이 얹힌 값 — 엔진이 그 대화의
   * 스레드를 여는 기준)으로, 없으면 홈 설정 기준으로 읽는다(RU-08 v2 verify23 신규-A).
   */
  configModel?: string;
  /**
   * Codex config 의 `model_reasoning_effort` 값 그대로 (RU-08 v2 #48) — 단계를 고르지 않은
   * 턴이 도는 단계(그 턴 모델이 이 단계를 목록에 두지 않으면 그 모델의 기본 단계). 읽는
   * 범위는 `configModel` 과 같다. config 에 없거나 읽기에 실패하면 생략.
   */
  configEffort?: string;
  /** 조회 실패 시에만 포함 (빈 models와 함께) */
  error?: string;
}

/**
 * Codex 사용량 롤링 윈도 (Epic 44, Story 44.5)
 * @description `account/rateLimits/read` 응답과 `account/rateLimits/updated`
 * 알림이 공유하는 윈도 슬롯 하나의 투영. 와이어 필드 대응 (44.5 프로브
 * [observed], v2 camelCase): `usedPercent` ← `usedPercent`,
 * `windowMinutes` ← **`windowDurationMins`**, `resetsAt` ← `resetsAt`
 * (epoch **초**). rollout 파일의 snake_case(`used_percent`/`window_minutes`)는
 * 영속 방언일 뿐 RPC 표면이 아니다.
 *
 * 윈도 슬롯 배치는 고정이 아니다 — 유휴 계정은 primary=10080분(주간) 단독
 * (secondary null), 활성 계정은 primary=300분(5h)+secondary=10080분(7d) 관측.
 * 라벨은 반드시 windowMinutes에서 파생하고 (300→"5h", 10080→"7d", 그 외 분값
 * 정직 표기), 슬롯 위치로 의미를 가정하지 않는다.
 */
export interface CodexRateLimitWindow {
  /** 윈도 사용률 (정수 퍼센트 관측 — 0~100) */
  usedPercent: number;
  /** 윈도 길이(분) — 와이어 `windowDurationMins` */
  windowMinutes?: number;
  /** 윈도 리셋 시각 (epoch 초) */
  resetsAt?: number;
}

/**
 * Codex 사용량 스냅샷 (Epic 44, Story 44.5)
 * @description read 응답의 `rateLimits` 필드와 updated 알림의
 * `params.rateLimits`가 공유하는 단일 wire shape의 투영 (44.5 프로브 — 같은
 * 객체, 매핑 함수 하나로 양쪽을 처리). Claude `SubscriptionRateLimit`과 어휘
 * 분리 — Codex 계약 종속 구조로, credit 교대/scopedWeekly 개념이 없다
 * (구독 계정 실측 credits = `{hasCredits:false}` — UI 이식 금지).
 * 소켓 이벤트 `codexRateLimit:update`의 payload이기도 하다.
 */
export interface CodexRateLimitSnapshot {
  primary?: CodexRateLimitWindow;
  secondary?: CodexRateLimitWindow;
  /** ChatGPT 플랜 라이브 값 (예: "plus") — 신원 카드의 JWT 캐시 유래 plan과 별개 채널 */
  planType?: string;
}

/**
 * Codex 사용량 API 응답 (Epic 44, Story 44.5)
 * @description GET /api/codex-usage 응답 형식. 항상 라이브 read (TTL 캐시
 * 없음 — 라이브 전용 원칙 AC3). 실패 시에도 HTTP 200 + `unavailableReason`
 * (graceful shape — /api/codex-models 관례). 사유는 구조화 enum으로 응답하고
 * 클라이언트가 로컬라이즈한다 (서버 locale 무접촉 — SM Decision 6).
 */
export interface CodexUsageResponse {
  rateLimits?: CodexRateLimitSnapshot;
  /**
   * 조회 불가 사유 — 'cli-missing'(바이너리 미해석) / 'not-authenticated'
   * (auth.json 부재) / 'probe-failed'(spawn·RPC·파싱 실패). 앞 두 사유는
   * spawn 없이 사전 판정된다 (비용 0).
   */
  unavailableReason?: 'cli-missing' | 'not-authenticated' | 'probe-failed';
  /** probe-failed 시 원인 메시지 (디버그 보조 — UI는 enum 사유가 1차) */
  errorMessage?: string;
}

/**
 * Codex 리셋 크레딧 재고
 * @description ChatGPT 백엔드가 계정별로 적립해 두는 rate-limit 리셋 재고.
 * 한도에 걸린 창을 기다리지 않고 즉시 새로 시작시키는 소모성 자산이며,
 * `CodexRateLimitSnapshot`(사용률 축)과는 별개 채널이다 — 후자는 app-server
 * `account/rateLimits/read`가 주고, 재고는 그 응답에 아예 실리지 않는다.
 */
export interface CodexResetCredits {
  /** Available credits, ordered by expiration. Absent when the detail read fails. */
  items?: Array<{
    id: string;
    /** UTC ISO timestamp; absent if upstream does not provide a valid expiration. */
    expiresAt?: string;
  }>;
  /** 계정에 적립된 총 재고 (wire `available_count`) */
  availableCount: number;
  /**
   * Upstream applicability hint (wire `applicable_available_count`).
   * Informational only: zero does not prevent a user-requested reset.
   */
  applicableCount: number;
  /** 조회 시점의 한도 도달 여부 (wire `rate_limit.limit_reached`) */
  limitReached: boolean;
  /** ChatGPT 플랜 라이브 값 (wire `plan_type`) */
  planType?: string;
}

/**
 * Codex 리셋 크레딧 조회 응답
 * @description GET /api/codex-reset-credits. 사용량 read와 달리 CLI 바이너리를
 * 띄우지 않고 `~/.codex/auth.json`의 토큰으로 ChatGPT 백엔드를 직접 조회하므로
 * 'cli-missing' 사유가 없다. 대신 토큰 만료·API 키 모드가 고유 사유로 붙는다.
 * 실패해도 HTTP 200 + 사유 enum (graceful shape — /api/codex-usage 관례).
 */
export interface CodexResetCreditsResponse {
  credits?: CodexResetCredits;
  /**
   * 조회 불가 사유 — 'not-authenticated'(auth.json 부재·토큰 없음·401) /
   * 'apikey-mode'(API 키 과금이라 구독 리셋 개념이 없음) /
   * 'probe-failed'(네트워크·파싱 실패).
   */
  unavailableReason?: 'not-authenticated' | 'apikey-mode' | 'probe-failed';
  /** probe-failed 시 원인 메시지 (디버그 보조 — UI는 enum 사유가 1차) */
  errorMessage?: string;
}

/**
 * Codex 리셋 크레딧 소모 응답
 * @description POST /api/codex-reset-credits/consume. 소모는 되돌릴 수 없으므로
 * 요청 성공을 그대로 성공으로 보고하지 않는다: 소모 직후 재조회한 재고를 함께
 * 실어 실제 해제 여부를 판정한다 (upstream codex#34865 — 적용됐다는 응답을
 * 받고도 한도가 그대로 남는 사례가 보고돼 있다).
 */
export interface CodexResetCreditConsumeResponse {
  /** True only when a re-read confirms a stock decrease and no remaining cap. */
  applied: boolean;
  /** 소모 후 재조회한 재고 — applied 판정의 근거이자 UI 갱신 소스 */
  credits?: CodexResetCredits;
  /**
   * Failure reasons: 'not-applicable' means no remaining stock before the request;
   * 'not-authenticated' / 'apikey-mode' /
   * 'request-failed' means the request failed; 'not-effective' means the
   * re-read could not confirm a stock decrease and removal of any cap; 'stock-changed' means
   * the caller confirmed a stock (`expectedAvailable`) the read before the spend no longer
   * showed — nothing was spent.
   */
  failureReason?:
    | 'not-applicable'
    | 'stock-changed'
    | 'not-authenticated'
    | 'apikey-mode'
    | 'request-failed'
    | 'not-effective';
  /** 실패 원인 메시지 (디버그 보조 — UI는 enum 사유가 1차) */
  errorMessage?: string;
}
