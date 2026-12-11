/**
 * TelegramSettingsSection Tests
 * Story 10.4: Telegram notification settings UI
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { TelegramSettingsSection } from '../TelegramSettingsSection';
import type { TelegramSettingsApiResponse } from '@hammoc/shared';

// Mock sonner
vi.mock('sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

// Mock preferences API
const mockGetTelegram = vi.fn();
const mockUpdateTelegram = vi.fn();
const mockTestTelegram = vi.fn();

vi.mock('../../../services/api/preferences', () => ({
  preferencesApi: {
    getTelegram: () => mockGetTelegram(),
    updateTelegram: (data: unknown) => mockUpdateTelegram(data),
    testTelegram: (overrides?: unknown) => mockTestTelegram(overrides),
  },
}));

const mockSettingsUnconfigured: TelegramSettingsApiResponse = {
  maskedBotToken: '',
  chatId: '',
  enabled: false,
  notifyPermission: true,
  notifyComplete: true,
  notifyError: true,
  envOverrides: [],
  hasBotToken: false,
  hasChatId: false,
};

const mockSettingsConfigured: TelegramSettingsApiResponse = {
  maskedBotToken: '••••••••5678',
  chatId: '123456789',
  enabled: true,
  notifyPermission: true,
  notifyComplete: true,
  notifyError: false,
  envOverrides: [],
  hasBotToken: true,
  hasChatId: true,
};

const mockSettingsEnvOverride: TelegramSettingsApiResponse = {
  maskedBotToken: '••••••••ABCD',
  chatId: '987654321',
  enabled: true,
  notifyPermission: true,
  notifyComplete: true,
  notifyError: true,
  envOverrides: ['botToken', 'chatId'],
  hasBotToken: true,
  hasChatId: true,
};

describe('TelegramSettingsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('TC-1: renders guide and input fields when unconfigured', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsUnconfigured);
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      expect(screen.getByText(/Telegram 알림을 설정하려면/)).toBeInTheDocument();
    });
    expect(screen.getByLabelText(/Bot Token/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Chat ID/)).toBeInTheDocument();
  });

  it('TC-2: shows masked bot token when configured', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsConfigured);
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      const input = screen.getByLabelText(/Bot Token/) as HTMLInputElement;
      expect(input.value).toBe('••••••••5678');
    });
  });

  it('TC-3: clicking 변경 button switches to edit mode', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsConfigured);
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      expect(screen.getAllByText('변경').length).toBeGreaterThan(0);
    });

    // Get the first 변경 button (Bot Token)
    const changeButtons = screen.getAllByText('변경');
    fireEvent.click(changeButtons[0]);

    expect(screen.getByText('저장')).toBeInTheDocument();
    expect(screen.getByText('취소')).toBeInTheDocument();
  });

  it('TC-4: saving bot token calls updateTelegram', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsConfigured);
    const updatedSettings = { ...mockSettingsConfigured, maskedBotToken: '••••••••9999' };
    mockUpdateTelegram.mockResolvedValueOnce(updatedSettings);
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      expect(screen.getAllByText('변경').length).toBeGreaterThan(0);
    });

    // Enter edit mode for bot token
    fireEvent.click(screen.getAllByText('변경')[0]);

    const input = screen.getByPlaceholderText('Bot Token을 입력하세요');
    fireEvent.change(input, { target: { value: 'new-token-9999' } });
    fireEvent.click(screen.getByText('저장'));

    await waitFor(() => {
      expect(mockUpdateTelegram).toHaveBeenCalledWith({ botToken: 'new-token-9999' });
    });
  });

  it('TC-5: enable toggle is disabled when botToken/chatId not set', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsUnconfigured);
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      const toggle = screen.getByLabelText('Telegram 알림 활성화') as HTMLInputElement;
      expect(toggle.disabled).toBe(true);
    });
    expect(screen.getByText('Bot Token과 Chat ID를 먼저 설정하세요.')).toBeInTheDocument();
  });

  it('TC-6: toggling enabled calls updateTelegram', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsConfigured);
    mockUpdateTelegram.mockResolvedValueOnce({ ...mockSettingsConfigured, enabled: false });
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      const toggle = screen.getByLabelText('Telegram 알림 활성화') as HTMLInputElement;
      expect(toggle.checked).toBe(true);
    });

    fireEvent.click(screen.getByLabelText('Telegram 알림 활성화'));

    await waitFor(() => {
      expect(mockUpdateTelegram).toHaveBeenCalledWith({ enabled: false });
    });
  });

  it('TC-7: notification type checkboxes render correctly', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsConfigured);
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      const permCheck = screen.getByLabelText(/권한 요청 알림/) as HTMLInputElement;
      expect(permCheck.checked).toBe(true);
    });

    const completeCheck = screen.getByLabelText(/완료 알림 — ✅/) as HTMLInputElement;
    expect(completeCheck.checked).toBe(true);

    const errorCheck = screen.getByLabelText(/에러 알림 — ❌/) as HTMLInputElement;
    expect(errorCheck.checked).toBe(false);
  });

  it('TC-8: test notification success shows indicator', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsConfigured);
    mockTestTelegram.mockResolvedValueOnce({ success: true });
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      expect(screen.getByText('테스트 알림 보내기')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('테스트 알림 보내기'));

    await waitFor(() => {
      expect(screen.getByText(/✅ 성공/)).toBeInTheDocument();
    });
  });

  it('TC-9: test notification failure shows error message', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsConfigured);
    mockTestTelegram.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      expect(screen.getByText('테스트 알림 보내기')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('테스트 알림 보내기'));

    await waitFor(() => {
      expect(screen.getByText(/❌ 실패: Unauthorized/)).toBeInTheDocument();
    });
  });

  it('TC-10: shows env override indicators', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsEnvOverride);
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      const overrideTexts = screen.getAllByText('(환경변수로 설정됨)');
      expect(overrideTexts.length).toBe(2);
    });
  });

  it('TC-11: retry button works on error', async () => {
    mockGetTelegram.mockRejectedValueOnce(new Error('network error'));
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      expect(screen.getByText(/오류가 발생했습니다/)).toBeInTheDocument();
    });

    mockGetTelegram.mockResolvedValueOnce(mockSettingsConfigured);
    fireEvent.click(screen.getByText('재시도'));

    await waitFor(() => {
      expect(screen.getByLabelText(/Bot Token/)).toBeInTheDocument();
    });
  });

  it('TC-12: guide links have correct URLs', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsUnconfigured);
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      const botFatherLink = screen.getByLabelText(/BotFather/) as HTMLAnchorElement;
      expect(botFatherLink.href).toBe('https://t.me/BotFather');
      expect(botFatherLink.target).toBe('_blank');
    });

    const userInfoLink = screen.getByLabelText(/userinfobot/) as HTMLAnchorElement;
    expect(userInfoLink.href).toBe('https://t.me/userinfobot');
  });

  it('TC-13: test button is disabled during cooldown', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsConfigured);
    mockTestTelegram.mockResolvedValueOnce({ success: true });
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      expect(screen.getByText('테스트 알림 보내기')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('테스트 알림 보내기'));

    await waitFor(() => {
      expect(screen.getByText(/✅ 성공/)).toBeInTheDocument();
    });

    // Button should be disabled during cooldown
    const testBtn = screen.getByRole('button', { name: /테스트 알림 보내기/ });
    expect(testBtn).toBeDisabled();
  });

  it('TC-14: test with unsaved botToken passes overrides', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsConfigured);
    mockTestTelegram.mockResolvedValueOnce({ success: true });
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      expect(screen.getAllByText('변경').length).toBeGreaterThan(0);
    });

    // Enter edit mode for bot token
    fireEvent.click(screen.getAllByText('변경')[0]);

    const input = screen.getByPlaceholderText('Bot Token을 입력하세요');
    fireEvent.change(input, { target: { value: 'test-token' } });

    // Click test button
    fireEvent.click(screen.getByText('테스트 알림 보내기'));

    await waitFor(() => {
      expect(mockTestTelegram).toHaveBeenCalledWith({ botToken: 'test-token' });
    });
  });

  // RU-13.3 v2 #28: on a ~368px mobile body the 320px max-width input plus the
  // row's buttons overflow, and flex shrank the buttons until their Korean labels
  // broke one syllable per line. Buttons must not shrink or wrap; the input takes
  // the remaining width (min-w-0 lets it go below its intrinsic width).
  const expectRowLayout = (input: HTMLElement, buttonLabels: string[]) => {
    expect(input).toHaveClass('min-w-0', 'flex-1', 'max-w-xs');
    const row = input.parentElement as HTMLElement;
    for (const label of buttonLabels) {
      const button = Array.from(row.querySelectorAll('button')).find(
        (b) => b.textContent === label,
      );
      expect(button, label).toBeDefined();
      expect(button).toHaveClass('shrink-0', 'whitespace-nowrap');
    }
  };

  it('RU-13.3 #28: view-state rows keep 변경/삭제 buttons unshrunk', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsConfigured);
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      expect(screen.getAllByText('변경').length).toBe(2);
    });

    expectRowLayout(screen.getByLabelText(/Bot Token/), ['변경', '삭제']);
    expectRowLayout(screen.getByLabelText(/Chat ID/), ['변경', '삭제']);
  });

  it('RU-13.3 #28: edit-state rows keep 저장/취소 buttons unshrunk', async () => {
    mockGetTelegram.mockResolvedValueOnce(mockSettingsConfigured);
    render(<TelegramSettingsSection />);

    await waitFor(() => {
      expect(screen.getAllByText('변경').length).toBe(2);
    });

    fireEvent.click(screen.getAllByText('변경')[0]);
    expectRowLayout(screen.getByPlaceholderText('Bot Token을 입력하세요'), ['저장', '취소']);
    fireEvent.click(screen.getByText('취소'));

    fireEvent.click(screen.getAllByText('변경')[1]);
    expectRowLayout(screen.getByPlaceholderText('Chat ID를 입력하세요'), ['저장', '취소']);
  });

  // RU-13.3 v2 verify30 #43: alwaysNotify and the four type switches are read by the
  // server for BOTH Telegram and Web Push, so a Web-Push-only user (Telegram channel
  // off) must still be able to change them, and they must not be drawn dimmed.
  const webPushOnly: TelegramSettingsApiResponse = {
    ...mockSettingsUnconfigured,
    baseUrl: '',
    notifyBackup: true,
    alwaysNotify: false,
  };

  const expectSharedBlockUndimmed = (alwaysNotify: HTMLElement) => {
    const block = alwaysNotify.closest('div.flex')?.parentElement as HTMLElement;
    expect(block).not.toHaveClass('opacity-50');
    const fieldset = screen.getByLabelText(/권한 요청 알림/).closest('fieldset') as HTMLElement;
    expect(fieldset).not.toHaveClass('opacity-50');
    expect(
      screen.getByText('항상 알림과 아래 알림 유형은 웹 푸시에도 적용됩니다.'),
    ).toBeInTheDocument();
  };

  it('RU-13.3 #43: Always notify is operable and undimmed while Telegram is off', async () => {
    mockGetTelegram.mockResolvedValueOnce(webPushOnly);
    mockUpdateTelegram.mockResolvedValueOnce({ ...webPushOnly, alwaysNotify: true });
    render(<TelegramSettingsSection />);

    const checkbox = (await screen.findByLabelText(/항상 알림 —/)) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(checkbox.disabled).toBe(false);
    expectSharedBlockUndimmed(checkbox);

    fireEvent.click(checkbox);
    await waitFor(() => {
      expect(mockUpdateTelegram).toHaveBeenCalledWith({ alwaysNotify: true });
    });
  });

  it('RU-13.3 #43: a stale alwaysNotify=true can be turned off while Telegram is off', async () => {
    mockGetTelegram.mockResolvedValueOnce({ ...webPushOnly, alwaysNotify: true });
    mockUpdateTelegram.mockResolvedValueOnce({ ...webPushOnly, alwaysNotify: false });
    render(<TelegramSettingsSection />);

    const checkbox = (await screen.findByLabelText(/항상 알림 —/)) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    expect(checkbox.disabled).toBe(false);
    expectSharedBlockUndimmed(checkbox);

    fireEvent.click(checkbox);
    await waitFor(() => {
      expect(mockUpdateTelegram).toHaveBeenCalledWith({ alwaysNotify: false });
    });
  });
});
