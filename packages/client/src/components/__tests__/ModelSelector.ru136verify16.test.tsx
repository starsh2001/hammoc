/**
 * RU-13.6 v2 #29 — the model picker speaks the app language: the "Default" entry, the
 * Mythos-class header and the model descriptions come from translation keys, in the chat
 * picker and in the project settings model list. Rendered with the real translations (ko).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, it, expect } from 'vitest';
import { cleanup, render, screen, fireEvent, within } from '@testing-library/react';
import i18n from '../../i18n';
import { ModelSelector, MODEL_GROUPS, modelGroupLabel, modelOptionDescription, modelOptionLabel } from '../ModelSelector';
import { usePreferencesStore } from '../../stores/preferencesStore';
import { useAccountStore } from '../../stores/accountStore';
import { useChatStore } from '../../stores/chatStore';

const ENGLISH_DESCRIPTIONS = /Latest Opus|Latest Sonnet|Highest capability|Coding \+ agentic|Speed \+ intelligence|Fastest|1M ctx|opt-in/;

beforeAll(() => i18n.changeLanguage('ko'));
beforeEach(() => {
  usePreferencesStore.setState({ preferences: {}, overrides: [], loaded: true });
  useChatStore.setState({ subscriptionRateLimit: null });
  useAccountStore.setState({
    isLoading: false,
    pendingKey: null,
    info: { email: 'a@example.com', subscriptionType: 'max', apiProvider: 'firstParty' },
  } as never);
});
afterEach(cleanup);
afterAll(() => i18n.changeLanguage('ko'));

describe('RU-13.6 v2 #29 — model picker in Korean', () => {
  it('chat picker: Default entry, Mythos-class header and descriptions are translated', () => {
    render(<ModelSelector model="" onModelChange={() => {}} activeModel={null} />);
    const trigger = screen.getByRole('button', { name: /모델/ });
    expect(trigger.getAttribute('aria-label')).toContain('기본');
    expect(trigger.getAttribute('title')).toMatch(/^기본 · 기본 \(/);
    fireEvent.click(trigger);

    const list = screen.getByRole('listbox');
    expect(within(list).getByRole('option', { name: /^기본/ })).toBeInTheDocument();
    expect(within(list).getByText('Mythos 급')).toBeInTheDocument();
    expect(within(list).getByText('최신 Opus')).toBeInTheDocument();
    expect(within(list).getByText('최고 성능 · 1M 컨텍스트')).toBeInTheDocument();
    expect(within(list).getByText('코딩 + 에이전트 · 1M 컨텍스트')).toBeInTheDocument();
    expect(list.textContent).not.toMatch(ENGLISH_DESCRIPTIONS);
    expect(list.textContent).not.toContain('Mythos-class');
  });

  it('shared label helpers (project settings list) translate every group and option', () => {
    const t = i18n.t.bind(i18n) as (key: string) => string;
    const text = MODEL_GROUPS.flatMap((group) => [
      modelGroupLabel(group, t),
      ...group.models.flatMap((opt) => [modelOptionLabel(opt, t), modelOptionDescription(opt, t)]),
    ]).join('\n');
    expect(text).not.toMatch(ENGLISH_DESCRIPTIONS);
    expect(text).not.toContain('Mythos-class');
    expect(text).not.toMatch(/model\./); // no raw key leaks through
    expect(modelGroupLabel(MODEL_GROUPS[0], t)).toBe('기본');
    expect(modelOptionLabel(MODEL_GROUPS[0].models[0], t)).toBe('기본');
  });
});
