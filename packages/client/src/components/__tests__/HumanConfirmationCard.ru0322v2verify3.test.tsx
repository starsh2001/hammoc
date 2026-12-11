/**
 * RU-03.2.2 v2 #13: a tool-call card drawn in the viewer's language (the test i18n runs in ko)
 * names its tool and its screen place in that language — not the tool's declared English title
 * or the server's English place text. An older server's card (no place id) and a tool this
 * client has no name for fall back to the server's English.
 */

import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, it, expect, vi } from 'vitest';
import type { HumanConfirmationCard } from '@hammoc/shared';

vi.mock('../../services/socket', () => ({ getSocket: () => ({ connected: true, emit: vi.fn(), on: vi.fn(), off: vi.fn() }) }));
vi.mock('../../services/api/confirmations', () => ({ confirmationsApi: { list: vi.fn(), source: vi.fn() } }));
vi.mock('../../services/api/scriptRunner', () => ({ scriptRunnerApi: { getInstanceSource: vi.fn() } }));

import { HumanConfirmationCardView } from '../HumanConfirmationCard';

const toolCard = (content: Record<string, unknown> = {}) =>
  ({
    id: 'card-t',
    action: 'tool-call',
    callerSessionId: 'sess-1',
    callerProjectSlug: 'app',
    createdAt: 1,
    status: 'open',
    content: {
      toolName: 'hammoc_project_permission_settings_update',
      toolTitle: "Change a Hammoc project's permission settings",
      grade: 'R3',
      global: false,
      projectSlugs: ['app'],
      sessions: [],
      effect: { kind: 'permission-mode', current: 'default', next: 'bypassPermissions' },
      callerCeiling: 'auto × workspace-write',
      items: [{ name: 'permissionMode', value: 'bypassPermissions' }],
      screen: 'project-settings',
      screenHint: 'Project settings',
      ...content,
    },
  }) as unknown as HumanConfirmationCard;

const draw = (card: HumanConfirmationCard) =>
  render(
    <MemoryRouter>
      <HumanConfirmationCardView card={card} inConversation onRespond={vi.fn()} />
    </MemoryRouter>,
  );

describe('tool-call card names in the viewer language (RU-03.2.2 v2 #13)', () => {
  it('the title and the screen place are Korean, with no English title or place text', () => {
    draw(toolCard());
    const text = screen.getByTestId('confirmation-card').textContent ?? '';
    expect(text).toContain("'프로젝트 권한 설정 바꾸기' 허용 확인");
    expect(text).toContain('화면에서는: 프로젝트 설정');
    expect(text).not.toContain("Change a Hammoc project's permission settings");
    expect(text).not.toContain('Project settings');
  });

  it("an older server's card (no place id) shows its English place text", () => {
    draw(toolCard({ screen: undefined }));
    expect(screen.getByTestId('confirmation-card').textContent).toContain('화면에서는: Project settings');
  });

  it('a tool or place this client has no name for falls back to the English the server sent', () => {
    draw(toolCard({ toolName: 'hammoc_future_tool', toolTitle: 'Do a future thing', screen: 'future-place', screenHint: 'Settings — Future' }));
    const text = screen.getByTestId('confirmation-card').textContent ?? '';
    expect(text).toContain("'Do a future thing' 허용 확인");
    expect(text).toContain('화면에서는: Settings — Future');
  });
});
