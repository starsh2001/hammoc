/**
 * RU-10.1.2 v2 verify18 #29: a local-only backup folder not known to be this project's comes
 * from the hook and MCP lists as a fact of its own (`localBackupNotOwned`), not as an invalid
 * config line — the stores keep it and the notice words it in the person's language: an owner
 * record that cannot be read is to be repaired or restored; one naming another folder is not
 * (those items are that folder's). The test i18n runs in ko.
 */

import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HarnessHookListResponse, HarnessMcpListResponse } from '@hammoc/shared';
import { HARNESS_HOOK_EVENTS } from '@hammoc/shared';
import i18n from '../../../../i18n';
import { LocalBackupNotOwnedNotice } from '../LocalBackupNotOwnedNotice';

const mockListHooks = vi.fn();
const mockListMcps = vi.fn();
vi.mock('../../../../services/api/harnessHooksApi', () => ({
  listHooks: (...args: unknown[]) => mockListHooks(...args),
  copyHook: vi.fn(),
  updateHook: vi.fn(),
}));
vi.mock('../../../../services/api/harnessMcpsApi', () => ({
  listMcps: (...args: unknown[]) => mockListMcps(...args),
  copyMcp: vi.fn(),
}));

const { useHarnessHookStore } = await import('../../../../stores/harnessHookStore');
const { useHarnessMcpStore } = await import('../../../../stores/harnessMcpStore');

const ownerFile = '/home/u/.claude/local-disabled/slug/owner.json';
const ko = (key: string) => i18n.getFixedT('ko', 'settings')(key);

describe('LocalBackupNotOwnedNotice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useHarnessHookStore.getState().reset();
    useHarnessMcpStore.getState().reset();
  });

  it('renders nothing when the folder is the project\'s', () => {
    const { container } = render(<LocalBackupNotOwnedNotice notOwned={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('an unreadable owner record: names the file to repair, in the screen\'s language', () => {
    render(<LocalBackupNotOwnedNotice notOwned={{ ownerFile, holder: 'unknown' }} />);
    expect(screen.getByText(ko('harness.localBackupNotOwned.title'))).toBeInTheDocument();
    expect(screen.getByText(ko('harness.localBackupNotOwned.unknown'))).toBeInTheDocument();
    expect(screen.getByText(ownerFile)).toBeInTheDocument();
    expect(ko('harness.localBackupNotOwned.unknown')).toContain('고치거나 되돌리세요');
  });

  it('an owner record naming another folder: says whose they are, without suggesting a repair', () => {
    render(<LocalBackupNotOwnedNotice notOwned={{ ownerFile, holder: 'other' }} />);
    const text = ko('harness.localBackupNotOwned.other');
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(text).not.toContain('고치');
    expect(screen.queryByText(ko('harness.localBackupNotOwned.unknown'))).not.toBeInTheDocument();
  });

  it('the hook and MCP stores keep the fact from the list response', async () => {
    const cardsByEvent = Object.fromEntries(HARNESS_HOOK_EVENTS.map((e) => [e, []])) as unknown as HarnessHookListResponse['cardsByEvent'];
    mockListHooks.mockResolvedValue({
      cardsByEvent, malformed: [], promptTypeSupport: 'unsupported', backupMtimeByScope: {},
      localBackupNotOwned: { ownerFile, holder: 'unknown' },
    } satisfies HarnessHookListResponse);
    mockListMcps.mockResolvedValue({
      cards: [], malformed: [], userFileKind: 'mcp.json', disableStrategy: 'backup',
      localBackupNotOwned: { ownerFile, holder: 'other' },
    } satisfies HarnessMcpListResponse);
    await useHarnessHookStore.getState().load('slug');
    await useHarnessMcpStore.getState().load('slug');
    expect(useHarnessHookStore.getState().localBackupNotOwned).toEqual({ ownerFile, holder: 'unknown' });
    expect(useHarnessHookStore.getState().malformed).toEqual([]);
    expect(useHarnessMcpStore.getState().localBackupNotOwned).toEqual({ ownerFile, holder: 'other' });
  });
});
