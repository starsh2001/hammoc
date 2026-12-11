/**
 * Preferences API - Global user preferences endpoints
 */

import { api } from './client';
import { socketIdHeader } from './socketHeader';
import type {
  UserPreferences,
  PreferencesApiResponse,
  TelegramSettingsApiResponse,
  UpdateTelegramSettingsRequest,
  WebPushSettingsApiResponse,
  WebPushSubscribeRequest,
  SystemPromptSectionsResponse,
  CodexInstructionsSectionsResponse,
} from '@hammoc/shared';

export const preferencesApi = {
  /** Get all preferences (includes _overrides metadata) */
  get: () => api.get<PreferencesApiResponse>('/preferences'),

  /** Update preferences (merge). Attaches the socket-id header so the server can
   *  exclude this browser from the multi-device broadcast (no self-echo).
   *  `keepalive` lets the request outlive the page (the page-hide flush). */
  update: (data: Partial<UserPreferences>, options?: { keepalive?: boolean }) =>
    api.patch<UserPreferences>('/preferences', data, { headers: socketIdHeader(), keepalive: options?.keepalive }),

  /** Get Telegram settings (masked token, env override info) */
  getTelegram: () => api.get<TelegramSettingsApiResponse>('/preferences/telegram'),

  /** Update Telegram settings */
  updateTelegram: (data: UpdateTelegramSettingsRequest) =>
    api.patch<TelegramSettingsApiResponse>('/preferences/telegram', data),

  /** Send test Telegram notification (optional overrides for unsaved values) */
  testTelegram: (overrides?: { botToken?: string; chatId?: string }) =>
    api.post<{ success: boolean; error?: string }>('/preferences/telegram/test', overrides),

  // ── Web Push ──────────────────────────────────────────────────────

  /** Get Web Push settings (enabled state, VAPID public key, subscription count) */
  getWebPush: () => api.get<WebPushSettingsApiResponse>('/preferences/webpush'),

  /** Update Web Push settings (enable/disable) */
  updateWebPush: (data: { enabled?: boolean }) =>
    api.patch<WebPushSettingsApiResponse>('/preferences/webpush', data),

  /** Register a push subscription on the server */
  subscribeWebPush: (data: WebPushSubscribeRequest) =>
    api.post<{ success: boolean; subscriptionCount: number }>('/preferences/webpush/subscribe', data),

  /** Remove a push subscription from the server */
  unsubscribeWebPush: (endpoint: string) =>
    api.delete<{ success: boolean; subscriptionCount: number }>('/preferences/webpush/subscribe', { endpoint }),

  /** Send a test Web Push notification */
  testWebPush: () =>
    api.post<{ success: boolean; error?: string }>('/preferences/webpush/test'),

  /** Get system prompt sections (no project required) */
  getSystemPromptTemplate: () =>
    api.get<SystemPromptSectionsResponse>('/preferences/system-prompt'),

  /** Get Codex instruction sections (Story 44.6 — no project required) */
  getCodexInstructions: () =>
    api.get<CodexInstructionsSectionsResponse>('/preferences/codex-instructions'),
};
