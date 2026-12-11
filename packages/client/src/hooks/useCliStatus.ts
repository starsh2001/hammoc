import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../services/api/client';
import { getSocket } from '../services/socket';
import i18n from '../i18n';
import { isClaudeAvailable } from '@hammoc/shared';
import type { CLIStatusResponse } from '@hammoc/shared';

interface UseCliStatusOptions {
  skip?: boolean; // true일 경우 자동 fetch 건너뜀
  pollingInterval?: number; // 자동 폴링 간격 (ms), 최소 30000 권장
}

interface UseCliStatusResult {
  cliStatus: CLIStatusResponse | null;
  isLoading: boolean;
  error: string | null;
  refetch: () => Promise<void>;
  isReady: boolean; // 표준 CLI 진단 축: cliInstalled && authenticated
  /**
   * Claude 엔진 가용성 (Story 44.4) — shared `isClaudeAvailable` 파생
   * (authenticated ∨ apiKeySet). 미로드/에러(null) 상태는 false (비낙관 파생 —
   * 로딩 낙관은 소비자의 스피너가 별도 처리).
   */
  isAvailable: boolean;
}

/**
 * CLI 상태를 조회하고 관리하는 커스텀 훅
 *
 * useCodexStatus와 대칭 구조 (Story 44.4): 초기 fetch + 창 포커스 refetch +
 * `claude:status-changed` 서버 푸시 refetch. 서버가 관측한 로그인/로그아웃/
 * 계정 전환/API 키 저장 전이가 새로고침 없이 모든 소비자에 반영된다.
 *
 * @param options.skip - true일 경우 자동 fetch/리스너 건너뜀
 * @param options.pollingInterval - 자동 폴링 간격 (ms), 설정 시 주기적으로 상태 확인
 *
 * @example
 * // 기본 사용 (수동 새로고침만)
 * const { cliStatus, refetch } = useCliStatus();
 *
 * @example
 * // 30초 간격 자동 폴링
 * const { cliStatus } = useCliStatus({ pollingInterval: 30000 });
 */
export function useCliStatus(options?: UseCliStatusOptions): UseCliStatusResult {
  const [cliStatus, setCliStatus] = useState<CLIStatusResponse | null>(null);
  const [isLoading, setIsLoading] = useState(!options?.skip);
  const [error, setError] = useState<string | null>(null);
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const hasDataRef = useRef(false);
  // Focus, the server push and polling each fire their own read, and a status read can take
  // seconds — answers may land out of order. A read that left just before a logout, arriving
  // after the one the logout push fired, would restore the old availability. Only the latest
  // read's answer counts.
  const requestSeqRef = useRef(0);

  const fetchStatus = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    // Only show loading when there's no cached status.
    if (!hasDataRef.current) {
      setIsLoading(true);
    }
    setError(null);
    try {
      const status = await api.get<CLIStatusResponse>('/cli-status');
      if (seq !== requestSeqRef.current) return;
      hasDataRef.current = true;
      setCliStatus(status);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setError(err instanceof Error ? err.message : i18n.t('notification:cliStatus.checkFailed'));
    } finally {
      if (seq === requestSeqRef.current) setIsLoading(false);
    }
  }, []);

  // 초기 fetch
  useEffect(() => {
    if (!options?.skip) {
      fetchStatus();
    }
  }, [fetchStatus, options?.skip]);

  // 창 포커스 시 재조회 (Story 44.4) — 외부 터미널에서 로그인/키 설정 후 복귀
  // 흐름 지원 (useCodexStatus 미러)
  useEffect(() => {
    if (options?.skip) return;
    const onFocus = () => {
      fetchStatus();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [fetchStatus, options?.skip]);

  // 서버 푸시 재조회 (Story 44.4) — 인앱 로그인/로그아웃 · 계정 전환 · API 키
  // 저장 시 `claude:status-changed` 브로드캐스트를 받아 새로고침 없이 즉시 반영.
  // 모든 소비자(EngineSelector·시드·설정·온보딩)가 이 훅 하나로 함께 갱신된다.
  useEffect(() => {
    if (options?.skip) return;
    const socket = getSocket();
    const onChanged = () => {
      fetchStatus();
    };
    socket.on('claude:status-changed', onChanged);
    return () => {
      socket.off('claude:status-changed', onChanged);
    };
  }, [fetchStatus, options?.skip]);

  // 자동 폴링 (Optional Enhancement)
  useEffect(() => {
    if (options?.pollingInterval && !options?.skip) {
      // 최소 간격 검증 (서버 부하 방지)
      const interval = Math.max(options.pollingInterval, 30000);

      pollingRef.current = setInterval(() => {
        fetchStatus();
      }, interval);

      return () => {
        if (pollingRef.current) {
          clearInterval(pollingRef.current);
        }
      };
    }
  }, [options?.pollingInterval, options?.skip, fetchStatus]);

  // 필수 항목: cliInstalled && authenticated (apiKeySet은 선택)
  const isReady =
    cliStatus?.cliInstalled === true && cliStatus?.authenticated === true;

  // 가용성 (Story 44.4): shared 술어 파생, null → false (비낙관)
  const isAvailable = cliStatus != null && isClaudeAvailable(cliStatus);

  return {
    cliStatus,
    isLoading,
    error,
    refetch: fetchStatus,
    isReady,
    isAvailable,
  };
}
