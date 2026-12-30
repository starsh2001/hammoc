/**
 * Story 61.9: the preferences save with its after-steps, shared by the REST route and the MCP
 * settings tools — each after-step runs exactly when its key is in the patch, and the
 * broadcast goes to every browser unless an origin is named; the global templates.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../preferencesService.js', () => ({
  preferencesService: { writePreferences: vi.fn(async (p: unknown) => p), readPreferences: vi.fn(async () => ({ customSystemPrompt: 'mine', codexCustomInstructions: 'codex-mine' })) },
}));
vi.mock('../representativeService.js', () => ({ representativeService: { refreshIdentity: vi.fn(async () => undefined) } }));
vi.mock('../diskSpaceMonitor.js', () => ({ diskSpaceMonitor: { checkNow: vi.fn() } }));
vi.mock('../notificationService.js', () => ({ notificationService: { reload: vi.fn() } }));
vi.mock('../webPushService.js', () => ({ webPushService: {} }));
vi.mock('../hammocMcpService.js', () => ({ hammocMcpService: { refreshToolVisibility: vi.fn() } }));
vi.mock('../../middleware/i18n.js', () => ({ invalidateI18nCache: vi.fn() }));
vi.mock('../../handlers/websocket.js', () => ({ broadcastPreferencesChange: vi.fn(), refreshChainCap: vi.fn() }));
vi.mock('../workspaceContext.js', () => ({
  SECTION_COMMON: 'common',
  SECTION_SDK: 'sdk',
  SECTION_CLI: 'cli',
  SECTION_BMAD: 'bmad',
  SECTION_CODEX_IDENTITY: 'identity',
  SECTION_CODEX_QUESTIONS: 'questions',
  TEMPLATE_VARIABLES: [{ name: 'gitBranch', description: 'b' }],
}));

import { LogLevel, type UserPreferences } from '@hammoc/shared';
import { applyPreferencesPatch, applyStoredServerLogLevel, buildGlobalInstructionsTemplate, sanitizePreferencesResponse } from '../preferencesApplyService.js';
import { preferencesService } from '../preferencesService.js';
import { applyLogLevelPreference, getEffectiveLogLevel } from '../../utils/logger.js';
import { representativeService } from '../representativeService.js';
import { diskSpaceMonitor } from '../diskSpaceMonitor.js';
import { notificationService } from '../notificationService.js';
import { hammocMcpService } from '../hammocMcpService.js';
import { invalidateI18nCache } from '../../middleware/i18n.js';
import { broadcastPreferencesChange, refreshChainCap } from '../../handlers/websocket.js';

// The level the logger starts at (LOG_LEVEL / the mode default) — nothing has changed it yet.
const defaultLevel = getEffectiveLogLevel();

beforeEach(() => vi.clearAllMocks());

describe('applyPreferencesPatch (Story 61.9)', () => {
  it('runs no after-step for an ordinary field, and broadcasts to every browser', async () => {
    await applyPreferencesPatch({ theme: 'light' });
    for (const fn of [hammocMcpService.refreshToolVisibility, refreshChainCap, invalidateI18nCache, notificationService.reload, diskSpaceMonitor.checkNow, representativeService.refreshIdentity]) {
      expect(fn).not.toHaveBeenCalled();
    }
    expect(broadcastPreferencesChange).toHaveBeenCalledWith({ theme: 'light' }, undefined);
  });

  it('runs each after-step its key triggers, and leaves the origin browser out when named', async () => {
    await applyPreferencesPatch(
      { language: 'ko', diskSpaceWarnGb: null, assistantName: 'Mo', webPush: { enabled: true }, hammocToolsDefault: { preset: 'off' } },
      { originSocketId: 'sock-1' },
    );
    expect(invalidateI18nCache).toHaveBeenCalledTimes(1);
    expect(diskSpaceMonitor.checkNow).toHaveBeenCalledTimes(1);
    expect(representativeService.refreshIdentity).toHaveBeenCalledTimes(1);
    expect(notificationService.reload).toHaveBeenCalledTimes(1);
    expect(hammocMcpService.refreshToolVisibility).toHaveBeenCalledTimes(1);
    expect(vi.mocked(broadcastPreferencesChange).mock.calls[0][1]).toBe('sock-1');
  });

  // RU-01.2.1 v2 #29: the synchronous chain-push check (MCP, schedules, runner reports)
  // reads a cap snapshot — the save itself refreshes it, so the very next push already
  // judges against the cap just saved, not whatever the last chat send left there.
  // Story BS-49 QA SEC-001: the security-override switch off takes back what it let through.
  it('turning the security-override switch off revokes network share and elevated preview grants', async () => {
    const shares = await import('../../utils/networkShareGrants.js');
    const previews = await import('../htmlPreviewAssetService.js');
    const revokeShares = vi.spyOn(shares, 'revokeNetworkShareGrants');
    const revokePreviews = vi.spyOn(previews, 'revokeHtmlPreviewGrants');
    // On is the default (owner 2026-12-23): clearing the key turns it back on — nothing revoked.
    vi.mocked(preferencesService.writePreferences).mockResolvedValueOnce({} as UserPreferences);
    await applyPreferencesPatch({ securityOverrideEnabled: null as unknown as undefined });
    expect(revokeShares).not.toHaveBeenCalled();
    vi.mocked(preferencesService.writePreferences).mockResolvedValueOnce({ securityOverrideEnabled: false } as UserPreferences);
    await applyPreferencesPatch({ securityOverrideEnabled: false });
    expect(revokeShares).toHaveBeenCalledTimes(1);
    expect(revokePreviews).toHaveBeenCalledWith('elevated');
  });

  it('a chain cap change refreshes the synchronous push cap snapshot at once', async () => {
    await applyPreferencesPatch({ chainMaxItems: 10 });
    expect(refreshChainCap).toHaveBeenCalledTimes(1);
    expect(refreshChainCap).toHaveBeenCalledWith(expect.objectContaining({ chainMaxItems: 10 }));
  });

  // RU-13.1 v2 #5: a save whose after-step is slow must not broadcast its (older) snapshot after
  // a later save's broadcast — receivers rebuild from the payload and would roll back.
  it('broadcasts each save in save order, even when an earlier save has a slow after-step', async () => {
    let releaseRefresh!: () => void;
    vi.mocked(hammocMcpService.refreshToolVisibility).mockImplementationOnce(
      () => new Promise<void>((resolve) => { releaseRefresh = resolve; }),
    );
    const first = applyPreferencesPatch({ hammocToolsDefault: { preset: 'off' } });
    await vi.waitFor(() => expect(hammocMcpService.refreshToolVisibility).toHaveBeenCalled());
    await applyPreferencesPatch({ displayName: 'later' });
    releaseRefresh();
    await first;

    const payloads = vi.mocked(broadcastPreferencesChange).mock.calls.map(([prefs]) => prefs);
    expect(payloads).toEqual([{ hammocToolsDefault: { preset: 'off' } }, { displayName: 'later' }]);
  });

  it('Story 63.5: the assistant switch alone reloads the notification service (its phone judgement reads it)', async () => {
    await applyPreferencesPatch({ assistantEnabled: false });
    expect(notificationService.reload).toHaveBeenCalledTimes(1);
    vi.clearAllMocks();
    await applyPreferencesPatch({ assistantEnabled: null as unknown as boolean });
    expect(notificationService.reload).toHaveBeenCalledTimes(1);
  });

  // RU-13.1 v2 #10: a backup restore's replacement patch clears the server log level with null
  // next to the snapshot's telegram — the level step threw after the save and the broadcast, so
  // the notification reload never ran and the restore reported `partial`.
  it('RU-13.1 v2 #10: a cleared server log level goes back to the default and the later after-steps still run', async () => {
    await applyPreferencesPatch({ debugServerLogLevel: 'ERROR' });
    expect(getEffectiveLogLevel()).toBe(LogLevel.ERROR);
    const patch = { telegram: { enabled: true, chatId: '1' }, debugServerLogLevel: null } as unknown as Partial<UserPreferences>;
    await expect(applyPreferencesPatch(patch)).resolves.toBeDefined();
    expect(getEffectiveLogLevel()).toBe(defaultLevel);
    expect(notificationService.reload).toHaveBeenCalledTimes(1);
  });

  it('RU-13.1 v2 #10: a value that is not a level leaves the level as it is, without throwing', async () => {
    for (const junk of [5, { a: 1 }, 'FOO']) {
      await expect(applyPreferencesPatch({ debugServerLogLevel: junk } as unknown as Partial<UserPreferences>)).resolves.toBeDefined();
      expect(getEffectiveLogLevel()).toBe(defaultLevel);
    }
  });
});

// RU-13.1 v2 #11: the stored server log level was applied only at the moment of a save, so after
// a restart the server ran at LOG_LEVEL / the default while the debug panel showed the stored one.
describe('applyStoredServerLogLevel (RU-13.1 v2 #11)', () => {
  beforeEach(() => applyLogLevelPreference(null));

  it('runs the server at the stored level', async () => {
    vi.mocked(preferencesService.readPreferences).mockResolvedValueOnce({ debugServerLogLevel: 'ERROR' });
    await applyStoredServerLogLevel();
    expect(getEffectiveLogLevel()).toBe(LogLevel.ERROR);
  });

  it('keeps the default without a stored level, with a junk one, and when the file cannot be read', async () => {
    vi.mocked(preferencesService.readPreferences).mockResolvedValueOnce({});
    await applyStoredServerLogLevel();
    expect(getEffectiveLogLevel()).toBe(defaultLevel);
    vi.mocked(preferencesService.readPreferences).mockResolvedValueOnce({ debugServerLogLevel: 7 } as unknown as UserPreferences);
    await applyStoredServerLogLevel();
    expect(getEffectiveLogLevel()).toBe(defaultLevel);
    vi.mocked(preferencesService.readPreferences).mockRejectedValueOnce(new Error('EACCES'));
    await expect(applyStoredServerLogLevel()).resolves.toBeUndefined();
    expect(getEffectiveLogLevel()).toBe(defaultLevel);
  });
});

describe('buildGlobalInstructionsTemplate / sanitizePreferencesResponse (Story 61.9)', () => {
  it('assembles each engine template with its own user area', async () => {
    expect(await buildGlobalInstructionsTemplate('claude')).toEqual({
      sections: { common: 'common', sdk: 'sdk', cli: 'cli', bmad: 'bmad' },
      userArea: 'mine',
      variables: [{ name: 'gitBranch', description: 'b' }],
    });
    expect(await buildGlobalInstructionsTemplate('codex')).toMatchObject({ sections: { identity: 'identity', questions: 'questions', bmad: 'bmad' }, userArea: 'codex-mine' });
  });

  it('drops the bot token only', () => {
    expect(sanitizePreferencesResponse({ theme: 'dark', telegram: { botToken: 't', chatId: '1' } })).toEqual({ theme: 'dark', telegram: { chatId: '1' } });
  });
});
