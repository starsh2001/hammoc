/**
 * RU-13.2 v2 verify22 #29 — a Korean particle written right after a closing bracket
 * ("붙여넣기(Ctrl+V)로") was left alone on the next line: keep-all removes breaks
 * between letters only, and the bracket/letter pair is a break opportunity. A word
 * joiner (U+2060) between them forbids that break. Real line breaking is checked by
 * the Z-layout scenarios (jsdom does no layout).
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { createElement } from 'react';
import { render, screen, renderHook } from '@testing-library/react';
import { toast } from 'sonner';
import i18n from '../i18n';
import { WORD_JOINER, joinParticleAfterBracket, isKoreanLanguage } from '../utils/koreanParticleJoin';
import { api, ApiError } from '../services/api/client';
import { MessageArea } from '../components/MessageArea';
import { useChatStore } from '../stores/chatStore';
import { useMessageStore } from '../stores/messageStore';
import { useStreaming } from '../hooks/useStreaming';
import { createMockSocket } from '../test-utils/mockSocket';
import * as socketModule from '../services/socket';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('../services/socket', () => ({
  getSocket: vi.fn(),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));

const J = WORD_JOINER;

describe('joinParticleAfterBracket', () => {
  it('joins a particle to the closing bracket before it', () => {
    expect(joinParticleAfterBracket('붙여넣기(Ctrl+V)로 이미지 업로드')).toBe(`붙여넣기(Ctrl+V)${J}로 이미지 업로드`);
    for (const close of [')', ']', '」', '』', '》', '〉']) {
      expect(joinParticleAfterBracket(`가${close}는`)).toBe(`가${close}${J}는`);
    }
  });

  it('leaves opening brackets, middle dots, spaces after a bracket and Latin text alone', () => {
    for (const s of ['Hammoc 내장 도구 (hammoc_*)', '승인·질문', '파일 (10개) 까지', 'Paste (Ctrl+V) to attach', '(a)b']) {
      expect(joinParticleAfterBracket(s)).toBe(s);
    }
  });

  it('is idempotent', () => {
    const once = joinParticleAfterBracket('수(10개)에 도달');
    expect(joinParticleAfterBracket(once)).toBe(once);
  });

  it('knows Korean language tags', () => {
    expect(isKoreanLanguage('ko')).toBe(true);
    expect(isKoreanLanguage('ko-KR')).toBe(true);
    for (const l of ['en', 'ja', 'zh-CN', 'kok', undefined, null]) expect(isKoreanLanguage(l as string)).toBe(false);
  });
});

describe('i18n applies it to Korean translations only', () => {
  // Keys built at run time: the key-parity scan reads literal t() keys and these exist only here.
  const key = ['test', 'koParticle'].join('.');
  const withValue = ['test', 'withValue'].join('.');
  const tail = ['test', 'tail'].join('.');
  const bundle = { test: { koParticle: '붙여넣기(Ctrl+V)로 업로드', withValue: '{{name}}을(를) 열었습니다', tail: '{{name}}에 저장' } };

  it('joins in Korean, after interpolation, and nowhere else', () => {
    i18n.addResourceBundle('ko', 'common', bundle, true, true);
    for (const lng of ['ja', 'zh-CN', 'en']) i18n.addResourceBundle(lng, 'common', bundle, true, true);

    expect(i18n.t(key, { lng: 'ko' })).toBe(`붙여넣기(Ctrl+V)${J}로 업로드`);
    // A space after the bracket is already a word boundary — nothing to join.
    expect(i18n.t(withValue, { lng: 'ko', name: 'x' })).toBe('x을(를) 열었습니다');
    // A value ending in a bracket is joined to the particle after it.
    expect(i18n.t(tail, { lng: 'ko', name: '설정(전역)' })).toBe(`설정(전역)${J}에 저장`);
    for (const lng of ['ja', 'zh-CN', 'en']) {
      expect(i18n.t(key, { lng })).toBe('붙여넣기(Ctrl+V)로 업로드');
    }
    // The opt-out for strings that leave the screen.
    expect(i18n.t(key, { lng: 'ko', applyPostProcessor: false })).toBe('붙여넣기(Ctrl+V)로 업로드');
  });

  it('a real Korean translation from the bundle comes out joined', () => {
    expect(i18n.language).toBe('ko');
    expect(i18n.t('settings:help.basicChatItems', { returnObjects: true }) as string[]).toEqual(
      expect.arrayContaining([expect.stringContaining(`(Ctrl+V)${J}로`)]),
    );
  });
});

describe('server error sentences get the same joining (Korean UI)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('joins the message of an error the server worded in Korean', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: 'X', message: '최대 첨부 파일 수(10개)에 도달했습니다' } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    const err = await api.get('/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message).toBe(`최대 첨부 파일 수(10개)${J}에 도달했습니다`);
  });
});

describe('socket server sentences get the same joining where they are shown (verify23 #29)', () => {
  // The server's Korean sentences reach the screen over the socket too: a turn's `error`
  // event (card, or a toast for a refusal that leaves the turn alone) — e.g. the Codex
  // model-rejection hint "… 기본값(Codex config)은 config.toml에 …".
  const SERVER = '모델 셀렉터에서 다른 모델을 고르세요. 기본값(Codex config)은 config.toml에 고정된 모델입니다.';
  const JOINED = SERVER.replace('(Codex config)은', `(Codex config)${J}은`);

  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', vi.fn(() => ({ observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    useChatStore.setState({ lastResultError: null, streamingSegments: [], isStreaming: false });
  });

  it('the turn error card (live, replay and stream:status all draw it) shows the joined sentence', () => {
    useChatStore.setState({ lastResultError: { subtype: 'error', result: SERVER, errors: [SERVER] } });
    render(createElement(MessageArea, { emptyState: createElement('div', null, 'empty') }, null));
    const card = screen.getByTestId('last-result-error');
    expect(card.querySelector('p')?.textContent).toBe(JOINED);
    expect(card.querySelector('li')?.textContent).toBe(JOINED);
    // The stored card stays as the server sent it (copy, comparisons).
    expect(useChatStore.getState().lastResultError?.result).toBe(SERVER);
  });

  it('a card left in the live segments shows it joined too', () => {
    const proto = Element.prototype as { scrollTo?: unknown };
    const had = proto.scrollTo;
    proto.scrollTo = vi.fn();
    useChatStore.setState({ streamingSegments: [{ type: 'result_error', subtype: 'error', result: SERVER }] as never });
    const view = render(createElement(MessageArea, { isStreaming: true }, createElement('div', null, 'm')));
    try {
      expect(screen.getAllByText(JOINED).length).toBeGreaterThan(0);
    } finally {
      view.unmount();
      if (had) proto.scrollTo = had;
      else delete proto.scrollTo;
    }
  });

  it('the `error` toasts (unrecorded interjection, a refusal the turn is not affected by) are joined', () => {
    const mockSocket = createMockSocket();
    vi.mocked(socketModule.getSocket).mockReturnValue(mockSocket as unknown as ReturnType<typeof socketModule.getSocket>);
    useMessageStore.setState({ messages: [], currentProjectSlug: 'p', currentSessionId: 's', isLoading: false, error: null });
    renderHook(() => useStreaming());

    mockSocket.trigger('error', { code: 'X', message: SERVER, turnUnaffected: true });
    mockSocket.trigger('error', { code: 'INTERJECTION_UNRECORDED', message: SERVER, restoreSource: 'chain' });
    expect(vi.mocked(toast.error).mock.calls.map((c) => c[0])).toEqual([JOINED, JOINED]);
  });

  it('nothing changes on a non-Korean screen', async () => {
    await i18n.changeLanguage('en');
    try {
      useChatStore.setState({ lastResultError: { subtype: 'error', result: SERVER } });
      render(createElement(MessageArea, { emptyState: createElement('div', null, 'empty') }, null));
      expect(screen.getByTestId('last-result-error').querySelector('p')?.textContent).toBe(SERVER);
    } finally {
      await i18n.changeLanguage('ko');
    }
  });
});
