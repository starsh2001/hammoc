import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../services/api/client';
import { getSocket } from '../services/socket';
import i18n from '../i18n';
import { isCodexInstallActive } from '@hammoc/shared';
import type { CodexStatusResponse } from '@hammoc/shared';

/** While the managed copy installs, the status is re-read this often for the progress. */
const INSTALL_POLL_MS = 1000;

interface UseCodexStatusOptions {
  skip?: boolean; // true일 경우 자동 fetch 건너뜀
}

interface UseCodexStatusResult {
  codexStatus: CodexStatusResponse | null;
  isLoading: boolean;
  error: string | null;
  refetch: () => Promise<void>;
  /** 설치 + 인증 모두 완료 — Codex 세션 생성 가능 */
  isReady: boolean;
  /** 관리 사본 설치 시작(진행 중이면 합류) — 응답 상태를 바로 반영하고 끝날 때까지 재조회 (Story BS-41) */
  install: () => Promise<void>;
  /** 관리 사본을 내려받거나 푸는 중 — "준비 중" */
  isInstalling: boolean;
}

/**
 * Codex CLI 가용성 상태 훅 (Epic 41, Story 41.4).
 *
 * useCliStatus와 같은 fetch/cache/error/isReady 구조로 GET /api/codex-status를
 * 조회한다 — 서버의 chat:send 사전 차단과 동일한 상태 소스(one truth, two gates).
 * EngineSelector의 가용성 게이트가 주 소비자.
 *
 * 창 포커스 시 자동 재조회: 다른 탭에서 로그인을 마치고 돌아온 사용자가 전체
 * 새로고침 없이 진행할 수 있도록.
 *
 * Story BS-41: Codex 는 Hammoc 이 고정 버전을 내려받아 둔 관리 사본으로만 돈다.
 * `install()` 이 설치를 시작하고, 설치가 진행 중인 동안(서버 기동 때 시작된 설치 포함)
 * 1초마다 상태를 다시 읽어 진행률을 보이다가 끝나면 멈춘다. 세 화면이 같은 서버 상태를
 * 읽으므로 한 화면에서 시작한 설치가 다른 화면에도 그대로 보인다.
 */
export function useCodexStatus(options?: UseCodexStatusOptions): UseCodexStatusResult {
  const [codexStatus, setCodexStatus] = useState<CodexStatusResponse | null>(null);
  const [isLoading, setIsLoading] = useState(!options?.skip);
  const [error, setError] = useState<string | null>(null);
  const hasDataRef = useRef(false);

  const fetchStatus = useCallback(async () => {
    // Only show loading when there's no cached status.
    if (!hasDataRef.current) {
      setIsLoading(true);
    }
    setError(null);
    try {
      const status = await api.get<CodexStatusResponse>('/codex-status');
      hasDataRef.current = true;
      setCodexStatus(status);
    } catch (err) {
      setError(err instanceof Error ? err.message : i18n.t('notification:cliStatus.checkFailed'));
    } finally {
      setIsLoading(false);
    }
  }, []);

  // 초기 fetch
  useEffect(() => {
    if (!options?.skip) {
      fetchStatus();
    }
  }, [fetchStatus, options?.skip]);

  // 창 포커스 시 재조회 — 다른 곳에서 install/login 후 복귀하는 흐름 지원
  useEffect(() => {
    if (options?.skip) return;
    const onFocus = () => {
      fetchStatus();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [fetchStatus, options?.skip]);

  // 서버 푸시 재조회 (Story 41.6) — 서버가 관측한 인앱 로그인/로그아웃 완료 시
  // `codex:status-changed` 브로드캐스트를 받아 새로고침 없이 즉시 반영. 모든 소비자
  // (EngineSelector·보드·큐·설정/온보딩 표면)가 이 훅 하나로 함께 갱신된다.
  useEffect(() => {
    if (options?.skip) return;
    const socket = getSocket();
    const onChanged = () => {
      fetchStatus();
    };
    socket.on('codex:status-changed', onChanged);
    return () => {
      socket.off('codex:status-changed', onChanged);
    };
  }, [fetchStatus, options?.skip]);

  const isInstalling = isCodexInstallActive(codexStatus?.install);

  // 설치 진행 중 재조회 — 진행률을 보이고, 끝나면(설치됨 또는 실패) 스스로 멈춘다.
  useEffect(() => {
    if (options?.skip || !isInstalling) return;
    const timer = setInterval(() => {
      void fetchStatus();
    }, INSTALL_POLL_MS);
    return () => clearInterval(timer);
  }, [fetchStatus, isInstalling, options?.skip]);

  const install = useCallback(async () => {
    setError(null);
    try {
      // The answer already carries the started install, so polling begins at once.
      setCodexStatus(await api.post<CodexStatusResponse>('/codex/install'));
      hasDataRef.current = true;
    } catch (err) {
      setError(err instanceof Error ? err.message : i18n.t('notification:cliStatus.checkFailed'));
    }
  }, []);

  const isReady = codexStatus?.cliInstalled === true && codexStatus?.authenticated === true;

  return {
    codexStatus,
    isLoading,
    error,
    refetch: fetchStatus,
    isReady,
    install,
    isInstalling,
  };
}
