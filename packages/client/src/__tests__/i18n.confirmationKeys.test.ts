/**
 * Story 64.2 i18n keys (AC 4, 10): the human confirmation card resolves in all six locales with
 * every value filled in, and `chat:confirmation` carries the same key set everywhere. Story 64.3
 * adds the resume reasons, the tool-call and run-level cards and their results (AC 8, 9, 14).
 * Story 64.4 adds the in-progress reason, the work it lists and the working-tree effect.
 */

import { describe, it, expect } from 'vitest';
import i18n from '../i18n';

const LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'es', 'pt'] as const;

const CASES: Array<{ key: string; vars?: Record<string, string> }> = [
  { key: 'confirmation.runnerResume.title', vars: { run: 'nightly' } },
  { key: 'confirmation.runnerResume.cause', vars: { cause: 'CAUSE' } },
  { key: 'confirmation.runnerResume.guide' },
  { key: 'confirmation.runnerResume.guideEdited' },
  { key: 'confirmation.runnerResume.approve' },
  { key: 'confirmation.requester.here' },
  { key: 'confirmation.requester.titled', vars: { title: 'Ask' } },
  { key: 'confirmation.requester.untitled' },
  { key: 'confirmation.deny' },
  { key: 'confirmation.reasked' },
  { key: 'confirmation.openRun' },
  { key: 'confirmation.openCause' },
  { key: 'confirmation.compare' },
  { key: 'confirmation.compareFailed' },
  { key: 'confirmation.answerInConversation' },
  { key: 'confirmation.offline' },
  ...['settling', 'approved', 'denied', 'alreadyHandled', 'gone', 'replaced'].map((k) => ({ key: `confirmation.result.${k}` })),
  { key: 'confirmation.result.approvedSkipped', vars: { names: 'child' } },
  { key: 'confirmation.result.failed', vars: { reason: 'REASON' } },
  // Story 64.3
  { key: 'confirmation.runnerResume.reasonWide' },
  { key: 'confirmation.runnerResume.reasonNoCeiling' },
  { key: 'confirmation.runnerResume.levelOne', vars: { level: 'LVL' } },
  { key: 'confirmation.runnerResume.levelBoth', vars: { own: 'OWN', root: 'ROOT' } },
  { key: 'confirmation.requesterAsk.here' },
  { key: 'confirmation.requesterAsk.titled', vars: { title: 'Ask' } },
  { key: 'confirmation.requesterAsk.untitled' },
  { key: 'confirmation.toolCall.title', vars: { title: 'TITLE' } },
  { key: 'confirmation.toolCall.what', vars: { tool: 'TOOL', grade: 'R4' } },
  { key: 'confirmation.toolCall.whereGlobal' },
  { key: 'confirmation.toolCall.whereProjects', vars: { projects: 'PROJ' } },
  { key: 'confirmation.toolCall.whereSessions', vars: { sessions: 'SESS' } },
  { key: 'confirmation.toolCall.effectPermissionMode', vars: { current: 'CUR', next: 'NEXT' } },
  { key: 'confirmation.toolCall.effectCodexPolicy', vars: { current: 'CUR', next: 'NEXT' } },
  ...['effectOpaque', 'effectCodeSurface', 'effectRewind', 'effectDeleteSurface', 'request', 'showValue', 'hideValue', 'valueFailed', 'masked', 'approve'].map((k) => ({
    key: `confirmation.toolCall.${k}`,
  })),
  { key: 'confirmation.toolCall.why', vars: { ceiling: 'CEIL' } },
  { key: 'confirmation.toolCall.screen', vars: { place: 'PLACE' } },
  { key: 'confirmation.toolCall.folded', vars: { count: '900' } },
  { key: 'confirmation.runLevel.title' },
  { key: 'confirmation.runLevel.launchScript', vars: { name: 'NAME' } },
  { key: 'confirmation.runLevel.launchAdHoc', vars: { label: 'LABEL' } },
  { key: 'confirmation.runLevel.launchAdHocUnnamed' },
  { key: 'confirmation.runLevel.launchConversation', vars: { head: 'HEAD' } },
  { key: 'confirmation.runLevel.launchBoard', vars: { item: 'ITEM', action: 'ACT' } },
  { key: 'confirmation.runLevel.launchFork', vars: { name: 'NAME' } },
  { key: 'confirmation.runLevel.launchMethodology', vars: { action: 'ACT' } },
  { key: 'confirmation.runLevel.project', vars: { project: 'PROJ' } },
  { key: 'confirmation.runLevel.why', vars: { mode: 'MODE' } },
  { key: 'confirmation.runLevel.auto' },
  { key: 'confirmation.runLevel.bypass' },
  { key: 'confirmation.answerInConversationValues' },
  { key: 'confirmation.result.settlingCall' },
  { key: 'confirmation.result.approvedCall', vars: { summary: 'SUM' } },
  { key: 'confirmation.result.approvedLaunch', vars: { level: 'LVL', summary: 'SUM' } },
  { key: 'confirmation.result.goneCall', vars: { reason: 'REASON' } },
  { key: 'confirmation.result.failedCall', vars: { reason: 'REASON' } },
  // Story 64.4
  ...['effectWorktree', 'whyInProgress', 'busySessions', 'busyRuns', 'runsBlock'].map((k) => ({ key: `confirmation.toolCall.${k}` })),
  { key: 'confirmation.toolCall.more', vars: { count: '3' } },
  // ISSUE-170
  ...['effectChange', 'effectDelete'].map((k) => ({ key: `confirmation.toolCall.${k}` })),
  { key: 'confirmation.toolCall.whyNarrowSandbox', vars: { ceiling: 'CEIL' } },
  // Story 64.5
  ...['whereSession', 'scheduleRunnerHeld', 'whyOtherProject'].map((k) => ({ key: `confirmation.toolCall.${k}` })),
  { key: 'confirmation.toolCall.scheduleFires', vars: { when: 'WHEN', timezone: 'TZ', rule: 'RULE' } },
  { key: 'confirmation.toolCall.scheduleMode', vars: { mode: 'MODE' } },
  { key: 'confirmation.toolCall.scheduleTargetMode', vars: { target: 'TARGET', mode: 'MODE' } },
];

function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([key, value]) => {
    // A plural form beside its plain key (`x_one` next to `x`) is a language's own grammar, not an extra key.
    if (/_(zero|one|two|few|many)$/.test(key) && key.replace(/_[a-z]+$/, '') in obj) return [];
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object') return leafKeys(value as Record<string, unknown>, path);
    return [path];
  });
}

describe('human confirmation card i18n keys (Story 64.2)', () => {
  it.each(LOCALES)('%s resolves every key, with every value filled in', (lng) => {
    const t = i18n.getFixedT(lng, 'chat');
    for (const { key, vars } of CASES) {
      const value = t(key, vars);
      expect(value, `${lng} ${key}`).not.toBe(key);
      expect(value, `${lng} ${key}`).not.toContain('{{');
      for (const filled of Object.values(vars ?? {})) expect(value, `${lng} ${key}`).toContain(filled);
    }
  });

  it('chat:confirmation carries the same keys in all six locales', () => {
    const keysOf = (lng: string) => leafKeys(i18n.getResource(lng, 'chat', 'confirmation') as Record<string, unknown>).sort();
    const reference = keysOf('en');
    // Tool titles and screen places (RU-03.2.2 v2 #13) are checked against the server's tool and place lists (server i18n.confirmationCardNames.test).
    expect(reference.filter((k) => !/^(toolTitles|screens)\./.test(k)).length).toBe(CASES.length);
    for (const lng of LOCALES) expect(keysOf(lng), lng).toEqual(reference);
  });
});
