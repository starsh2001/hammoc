import { describe, it, expect } from 'vitest';
import path from 'node:path';
import type { CodexApprovalPolicy, CodexSandboxPolicy, PermissionMode } from '@hammoc/shared';
import {
  UNKNOWN_CEILING,
  isBypassCeiling,
  isReadOnlyCeiling,
  judgeGrade,
  type GradeJudgeInput,
  type GradeTarget,
  type McpCallCeiling,
} from '../mcpGradePolicy.js';
import { codexCapForMode } from '../mcpToolPolicy.js';

// Story 61.1 — the ceiling × grade matrix of Epic 61 decision 2, judged by a pure function.

const CALLER_DIR = path.resolve('/work/home-project');
const caller = { sessionId: 'caller-1', projectPath: CALLER_DIR };

const claude = (mode: PermissionMode): McpCallCeiling => ({ provider: 'claude', mode, codex: codexCapForMode(mode) });
const codex = (approvalPolicy: CodexApprovalPolicy, sandboxPolicy: CodexSandboxPolicy): McpCallCeiling => ({
  provider: 'codex',
  mode: 'default',
  codex: { approvalPolicy, sandboxPolicy },
});

const OWN: GradeTarget = { projectSlugs: ['home'] };
const OTHER: GradeTarget = { projectSlugs: ['other'] };
const GLOBAL: GradeTarget = { global: true };

function judge(partial: Partial<GradeJudgeInput> & Pick<GradeJudgeInput, 'grade' | 'ceiling'>) {
  return judgeGrade({ caller, target: {}, ...partial });
}

const okFor = (input: Parameters<typeof judge>[0]) => judge(input).ok;
const kindFor = (input: Parameters<typeof judge>[0]) => {
  const v = judge(input);
  return v.ok ? 'ok' : v.kind;
};

describe('ceiling readings', () => {
  it('read-only: Claude plan, Codex read-only sandbox; unknown reads both axes narrowest', () => {
    expect(isReadOnlyCeiling(claude('plan'))).toBe(true);
    expect(isReadOnlyCeiling(claude('default'))).toBe(false);
    // a Claude Ask session's derived Codex cap is read-only — it must NOT make it read-only
    expect(isReadOnlyCeiling(claude('default'))).toBe(false);
    expect(isReadOnlyCeiling(codex('never', 'read-only'))).toBe(true);
    expect(isReadOnlyCeiling(codex('untrusted', 'workspace-write'))).toBe(false);
    expect(isReadOnlyCeiling(UNKNOWN_CEILING)).toBe(true);
  });

  it('Bypass is exactly bypassPermissions / never × danger-full-access', () => {
    expect(isBypassCeiling(claude('bypassPermissions'))).toBe(true);
    expect(isBypassCeiling(claude('dontAsk'))).toBe(false);
    expect(isBypassCeiling(claude('auto'))).toBe(false);
    expect(isBypassCeiling(codex('never', 'danger-full-access'))).toBe(true);
    expect(isBypassCeiling(codex('auto', 'danger-full-access'))).toBe(false);
    expect(isBypassCeiling(codex('never', 'workspace-write'))).toBe(false);
    expect(isBypassCeiling(UNKNOWN_CEILING)).toBe(false);
  });
});

describe('R1', () => {
  it('always passes — even unbound or read-only', () => {
    expect(judgeGrade({ grade: 'R1', ceiling: UNKNOWN_CEILING, target: {} }).ok).toBe(true);
    expect(okFor({ grade: 'R1', ceiling: claude('plan') })).toBe(true);
  });
});

describe('R2 — Claude modes × own / other / global', () => {
  const allowed: PermissionMode[] = ['default', 'acceptEdits', 'auto', 'bypassPermissions', 'dontAsk'];
  for (const mode of allowed) {
    for (const [label, target] of [['own', OWN], ['other', OTHER], ['global', GLOBAL]] as const) {
      it(`${mode} × ${label} → allowed (the existing permission flow decides next)`, () => {
        expect(okFor({ grade: 'R2', ceiling: claude(mode), target })).toBe(true);
      });
    }
  }
  for (const [label, target] of [['own', OWN], ['other', OTHER], ['global', GLOBAL]] as const) {
    it(`plan × ${label} → read-only refusal`, () => {
      expect(kindFor({ grade: 'R2', ceiling: claude('plan'), target })).toBe('read-only');
    });
  }
});

describe('R2 — Codex approval × sandbox', () => {
  const approvals: CodexApprovalPolicy[] = ['untrusted', 'on-request', 'auto', 'never'];
  for (const approval of approvals) {
    it(`${approval} × read-only → refused everywhere`, () => {
      for (const target of [OWN, OTHER, GLOBAL]) {
        expect(kindFor({ grade: 'R2', ceiling: codex(approval, 'read-only'), target })).toBe('read-only');
      }
    });
    it(`${approval} × workspace-write → own/other allowed, global refused`, () => {
      expect(okFor({ grade: 'R2', ceiling: codex(approval, 'workspace-write'), target: OWN })).toBe(true);
      expect(okFor({ grade: 'R2', ceiling: codex(approval, 'workspace-write'), target: OTHER })).toBe(true);
      expect(kindFor({ grade: 'R2', ceiling: codex(approval, 'workspace-write'), target: GLOBAL })).toBe('global-target');
    });
    it(`${approval} × danger-full-access → global allowed`, () => {
      expect(okFor({ grade: 'R2', ceiling: codex(approval, 'danger-full-access'), target: GLOBAL })).toBe(true);
    });
  }
});

describe('unbound / no stream', () => {
  it('an unbound call is refused for R2 and above', () => {
    for (const grade of ['R2', 'R3', 'R4', 'R5'] as const) {
      expect(judgeGrade({ grade, ceiling: UNKNOWN_CEILING, target: {} })).toMatchObject({ ok: false, kind: 'unbound' });
    }
  });
  // Story 64.1: an unknown ceiling is refused as unknown — before (and not as) read-only.
  it('a bound caller whose ceiling is unknown (no stream, no resident engine) → R2+ refused as unknown', () => {
    for (const grade of ['R2', 'R3', 'R4', 'R5'] as const) {
      expect(kindFor({ grade, ceiling: UNKNOWN_CEILING })).toBe('unknown-ceiling');
    }
    const v = judgeGrade({ grade: 'R2', caller: { sessionId: 's' }, ceiling: UNKNOWN_CEILING, target: {} });
    expect(v.ok ? '' : v.reason).toContain('no turn in progress');
    expect(v.ok ? '' : v.reason).not.toMatch(/read-only/);
  });
  it('R1 is still allowed with an unknown ceiling; Plan / Codex read-only keep the read-only refusal', () => {
    expect(judgeGrade({ grade: 'R1', caller: { sessionId: 's' }, ceiling: UNKNOWN_CEILING, target: {} })).toEqual({ ok: true });
    expect(kindFor({ grade: 'R2', ceiling: claude('plan') })).toBe('read-only');
    expect(kindFor({ grade: 'R2', ceiling: codex('never', 'read-only') })).toBe('read-only');
  });
});

describe('common premise — read-only and global-target gates apply to R3–R5 first', () => {
  const narrowing: GradeTarget = { change: { kind: 'permission-mode', current: 'auto', next: 'default' } };
  const r5: GradeTarget = { confirm: 'x', sessionIds: ['other-session'] };
  it('Claude plan refuses an R3 narrowing and an R5 with matching confirm', () => {
    expect(kindFor({ grade: 'R3', ceiling: claude('plan'), target: narrowing })).toBe('read-only');
    expect(kindFor({ grade: 'R5', ceiling: claude('plan'), target: r5, confirm: 'x' })).toBe('read-only');
  });
  it('Codex never × read-only (calls MCP tools unasked) refuses them too', () => {
    expect(kindFor({ grade: 'R3', ceiling: codex('never', 'read-only'), target: narrowing })).toBe('read-only');
    expect(kindFor({ grade: 'R5', ceiling: codex('never', 'read-only'), target: r5, confirm: 'x' })).toBe('read-only');
    expect(kindFor({ grade: 'R4', ceiling: codex('untrusted', 'read-only') })).toBe('read-only');
  });
  it('Codex workspace-write refuses an R5 on a global target', () => {
    expect(kindFor({ grade: 'R5', ceiling: codex('never', 'workspace-write'), target: { ...GLOBAL, confirm: 'x' }, confirm: 'x' })).toBe('global-target');
  });
  // ISSUE-170: the gate asks a person about the global target and must learn what else stands.
  it('globalTargetAsked lifts only the global-target threshold — read-only, confirm and Bypass still judge', () => {
    const ww = codex('auto', 'workspace-write');
    expect(okFor({ grade: 'R2', ceiling: ww, target: GLOBAL, globalTargetAsked: true })).toBe(true);
    expect(kindFor({ grade: 'R5', ceiling: ww, target: { ...GLOBAL, confirm: 'x' }, confirm: 'y', globalTargetAsked: true })).toBe('confirm-mismatch');
    expect(kindFor({ grade: 'R4', ceiling: ww, target: GLOBAL, globalTargetAsked: true })).toBe('needs-bypass');
    expect(kindFor({ grade: 'R2', ceiling: codex('auto', 'read-only'), target: GLOBAL, globalTargetAsked: true })).toBe('read-only');
  });
});

describe('R3 — narrowing is free, widening and opaque values need Bypass', () => {
  const pm = (current: PermissionMode, next: PermissionMode): GradeTarget => ({ change: { kind: 'permission-mode', current, next } });
  it('permission-mode narrowing / equal → allowed from Ask', () => {
    expect(okFor({ grade: 'R3', ceiling: claude('default'), target: pm('bypassPermissions', 'default') })).toBe(true);
    expect(okFor({ grade: 'R3', ceiling: claude('default'), target: pm('auto', 'auto') })).toBe(true);
    expect(okFor({ grade: 'R3', ceiling: claude('default'), target: pm('auto', 'plan') })).toBe(true);
  });
  it('permission-mode widening → Bypass only (incl. dontAsk → auto, a result-axis widening)', () => {
    expect(kindFor({ grade: 'R3', ceiling: claude('auto'), target: pm('default', 'auto') })).toBe('needs-bypass');
    expect(kindFor({ grade: 'R3', ceiling: claude('dontAsk'), target: pm('dontAsk', 'auto') })).toBe('needs-bypass');
    expect(okFor({ grade: 'R3', ceiling: claude('bypassPermissions'), target: pm('dontAsk', 'auto') })).toBe(true);
    expect(okFor({ grade: 'R3', ceiling: codex('never', 'danger-full-access'), target: pm('default', 'bypassPermissions') })).toBe(true);
  });
  // RU-05.1 v2 #3 (owner decision 2026-10-27): acceptEdits < auto < Bypass, so
  // acceptEdits → auto is a widening an Auto caller cannot make on its own.
  it('permission-mode acceptEdits → auto is a widening; auto → acceptEdits narrows', () => {
    expect(kindFor({ grade: 'R3', ceiling: claude('auto'), target: pm('acceptEdits', 'auto') })).toBe('needs-bypass');
    expect(okFor({ grade: 'R3', ceiling: claude('bypassPermissions'), target: pm('acceptEdits', 'auto') })).toBe(true);
    expect(okFor({ grade: 'R3', ceiling: claude('default'), target: pm('auto', 'acceptEdits') })).toBe(true);
  });
  const cp = (current: [CodexApprovalPolicy, CodexSandboxPolicy], next: [CodexApprovalPolicy, CodexSandboxPolicy]): GradeTarget => ({
    change: {
      kind: 'codex-policy',
      current: { approvalPolicy: current[0], sandboxPolicy: current[1] },
      next: { approvalPolicy: next[0], sandboxPolicy: next[1] },
    },
  });
  it('Codex policy narrowing / equal on both axes → allowed', () => {
    expect(okFor({ grade: 'R3', ceiling: claude('default'), target: cp(['never', 'danger-full-access'], ['untrusted', 'read-only']) })).toBe(true);
    expect(okFor({ grade: 'R3', ceiling: claude('default'), target: cp(['auto', 'workspace-write'], ['auto', 'workspace-write']) })).toBe(true);
  });
  it('Codex policy widening on ONE axis → Bypass only', () => {
    expect(kindFor({ grade: 'R3', ceiling: claude('auto'), target: cp(['untrusted', 'workspace-write'], ['untrusted', 'danger-full-access']) })).toBe('needs-bypass');
    expect(kindFor({ grade: 'R3', ceiling: claude('auto'), target: cp(['on-request', 'workspace-write'], ['never', 'read-only']) })).toBe('needs-bypass');
    expect(okFor({ grade: 'R3', ceiling: claude('bypassPermissions'), target: cp(['untrusted', 'workspace-write'], ['never', 'danger-full-access']) })).toBe(true);
  });
  it('opaque (and a missing change) → Bypass only; dontAsk and Codex auto × full are not Bypass', () => {
    const opaque: GradeTarget = { change: { kind: 'opaque' } };
    expect(kindFor({ grade: 'R3', ceiling: claude('dontAsk'), target: opaque })).toBe('needs-bypass');
    expect(kindFor({ grade: 'R3', ceiling: codex('auto', 'danger-full-access'), target: opaque })).toBe('needs-bypass');
    expect(kindFor({ grade: 'R3', ceiling: claude('auto'), target: {} })).toBe('needs-bypass');
    expect(okFor({ grade: 'R3', ceiling: claude('bypassPermissions'), target: opaque })).toBe(true);
    expect(okFor({ grade: 'R3', ceiling: codex('never', 'danger-full-access'), target: opaque })).toBe(true);
  });
  it('the refusal names the screen place', () => {
    const v = judge({ grade: 'R3', ceiling: claude('auto'), target: { change: { kind: 'opaque' } }, screenHint: 'Settings › Permissions' });
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.reason).toContain("A person changes this in Hammoc's screen (Settings › Permissions)");
    }
  });
});

describe('R4 — Bypass only', () => {
  it.each([
    [claude('default'), false],
    [claude('auto'), false],
    [claude('dontAsk'), false],
    [claude('bypassPermissions'), true],
    [codex('auto', 'danger-full-access'), false],
    [codex('never', 'workspace-write'), false],
    [codex('never', 'danger-full-access'), true],
  ])('%o → %s', (ceiling, ok) => {
    expect(okFor({ grade: 'R4', ceiling })).toBe(ok);
  });
});

describe('R5 — confirm, not yourself, nothing in progress', () => {
  const bypass = claude('bypassPermissions');
  it('confirm must restate one target exactly', () => {
    expect(okFor({ grade: 'R5', ceiling: bypass, target: { confirm: 'ISSUE-7' }, confirm: 'ISSUE-7' })).toBe(true);
    expect(kindFor({ grade: 'R5', ceiling: bypass, target: { confirm: 'ISSUE-7' }, confirm: 'issue-7' })).toBe('confirm-mismatch');
    expect(kindFor({ grade: 'R5', ceiling: bypass, target: { confirm: 'ISSUE-7' } })).toBe('confirm-mismatch');
    expect(kindFor({ grade: 'R5', ceiling: bypass, target: {}, confirm: 'ISSUE-7' })).toBe('confirm-mismatch');
  });
  it('several targets: the same set, order-free', () => {
    const target: GradeTarget = { confirm: ['a', 'b'] };
    expect(okFor({ grade: 'R5', ceiling: bypass, target, confirm: ['b', 'a'] })).toBe(true);
    expect(kindFor({ grade: 'R5', ceiling: bypass, target, confirm: ['a'] })).toBe('confirm-mismatch');
    expect(kindFor({ grade: 'R5', ceiling: bypass, target, confirm: ['a', 'b', 'c'] })).toBe('confirm-mismatch');
    expect(kindFor({ grade: 'R5', ceiling: bypass, target, confirm: 'a,b' })).toBe('confirm-mismatch');
  });
  it('R5 is allowed from an Ask session (R5 adds no Bypass gate by itself)', () => {
    expect(okFor({ grade: 'R5', ceiling: claude('default'), target: { confirm: 'x' }, confirm: 'x' })).toBe(true);
  });
  it('refuses the calling session itself', () => {
    expect(kindFor({ grade: 'R5', ceiling: bypass, target: { confirm: 'caller-1', sessionIds: ['caller-1'] }, confirm: 'caller-1' })).toBe('self-target');
    expect(okFor({ grade: 'R5', ceiling: bypass, target: { confirm: 's2', sessionIds: ['s2'] }, confirm: 's2' })).toBe(true);
  });
  it("refuses the caller's own project folder: same, parent, child", () => {
    for (const p of [CALLER_DIR, path.dirname(CALLER_DIR), path.join(CALLER_DIR, 'nested')]) {
      expect(kindFor({ grade: 'R5', ceiling: bypass, target: { confirm: 'x', projectPaths: [p] }, confirm: 'x' })).toBe('self-target');
    }
    expect(okFor({ grade: 'R5', ceiling: bypass, target: { confirm: 'x', projectPaths: [path.resolve('/work/home-project-2')] }, confirm: 'x' })).toBe(true);
  });
  it.runIf(process.platform === 'win32')('Windows: the same path in a different case is the same folder', () => {
    expect(kindFor({ grade: 'R5', ceiling: bypass, target: { confirm: 'x', projectPaths: [CALLER_DIR.toUpperCase()] }, confirm: 'x' })).toBe('self-target');
  });
  it('a project target with no caller projectPath is refused (fail-closed)', () => {
    const v = judgeGrade({ grade: 'R5', caller: { sessionId: 'c' }, ceiling: bypass, target: { confirm: 'x', projectPaths: ['/x'] }, confirm: 'x' });
    expect(v).toMatchObject({ ok: false, kind: 'self-target' });
  });
  it('worktree-destructive: other turns or runner runs refuse; none passes', () => {
    const base = { grade: 'R5' as const, ceiling: bypass, target: { confirm: 'x' }, confirm: 'x', worktreeDestructive: true };
    expect(kindFor({ ...base, activity: { otherTurns: 1, runnerRuns: 0 } })).toBe('in-progress');
    expect(kindFor({ ...base, activity: { otherTurns: 0, runnerRuns: 1 } })).toBe('in-progress');
    expect(kindFor({ ...base })).toBe('in-progress');
    expect(okFor({ ...base, activity: { otherTurns: 0, runnerRuns: 0 } })).toBe(true);
  });
});

describe('several thresholds', () => {
  it('R5 + alsoRequireBypass needs both confirm and Bypass', () => {
    const target: GradeTarget = { confirm: 'hook' };
    expect(kindFor({ grade: 'R5', ceiling: claude('auto'), target, confirm: 'hook', alsoRequireBypass: true })).toBe('needs-bypass');
    expect(kindFor({ grade: 'R5', ceiling: claude('bypassPermissions'), target, confirm: 'nope', alsoRequireBypass: true })).toBe('confirm-mismatch');
    expect(okFor({ grade: 'R5', ceiling: claude('bypassPermissions'), target, confirm: 'hook', alsoRequireBypass: true })).toBe(true);
  });
});

describe('refusal texts', () => {
  it('read-only refusal names the read-only session', () => {
    const v = judge({ grade: 'R2', ceiling: claude('plan') });
    expect(!v.ok && v.reason).toContain('this session is read-only (Plan / read-only sandbox)');
  });
  it('in-progress refusal counts what is running', () => {
    const v = judge({ grade: 'R5', ceiling: claude('bypassPermissions'), target: { confirm: 'x' }, confirm: 'x', worktreeDestructive: true, activity: { otherTurns: 2, runnerRuns: 1 } });
    expect(!v.ok && v.reason).toContain('2 running turn(s)');
  });
  it('a tool that names nothing for `confirm` is refused as its own fault, with who to tell (Story 64.1)', () => {
    const v = judge({ grade: 'R5', ceiling: claude('bypassPermissions'), target: {}, confirm: 'x' });
    expect(!v.ok && v.reason).toContain('cannot be confirmed');
    expect(!v.ok && v.reason).toContain('tell a person');
  });
});
