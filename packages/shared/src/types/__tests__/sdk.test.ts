/**
 * Tests for the native-1M model helpers in sdk.ts.
 *
 * Policy under test: Opus-family models (Opus 5 + 4.6/4.7/4.8) auto-upgrade to 1M
 * (free on Max), Sonnet 4.6 defaults to 200K and only runs at 1M via an explicit
 * `[1m]` opt-in, Mythos-class models (Fable/Mythos) are always 1M and sent bare,
 * and the context meter must report the *real* window. Billing is a separate axis and
 * depends on the subscription tier: Mythos 5 always bills to usage credits, while
 * Fable 5 is included on Max / Team Premium but credit-billed on Pro / Team Standard.
 */

import { describe, it, expect } from 'vitest';
import {
  CLI_ENGINE_MODE_BLOCKED,
  resolveEngineMode,
  isPlaceholderModelId,
  realModelId,
  stripNative1MSuffix,
  hasNative1MSuffix,
  isNative1MModel,
  isAutoNative1MModel,
  isMythosClassModel,
  isCreditOnlyModel,
  modelBillsToCreditsNow,
  subscriptionIncludesPlanGatedModels,
  resolveEffectiveModel,
  effectiveModelIs1M,
  correctContextWindow,
  getContextUsagePercent,
  getCodexContextUsagePercent,
  getContextRingPercent,
  CODEX_BASELINE_TOKENS,
} from '../sdk.js';

describe('isPlaceholderModelId', () => {
  it('flags the engine-authored `<synthetic>` marker', () => {
    // What the engine writes into the model field of a message it produced itself —
    // a usage-limit notice, an auth failure — with no API call behind it.
    expect(isPlaceholderModelId('<synthetic>')).toBe(true);
    expect(isPlaceholderModelId(' <synthetic> ')).toBe(true);
  });

  it('flags any angle-bracketed marker, not just the one observed', () => {
    expect(isPlaceholderModelId('<none>')).toBe(true);
    expect(isPlaceholderModelId('<unknown>')).toBe(true);
  });

  it('leaves real model ids and empty input alone', () => {
    expect(isPlaceholderModelId('claude-opus-4-6')).toBe(false);
    expect(isPlaceholderModelId('claude-sonnet-4-6[1m]')).toBe(false);
    expect(isPlaceholderModelId('opus')).toBe(false);
    expect(isPlaceholderModelId('')).toBe(false);
    expect(isPlaceholderModelId(undefined)).toBe(false);
  });
});

describe('realModelId', () => {
  it('drops a placeholder so the caller keeps its last real model', () => {
    expect(realModelId('<synthetic>')).toBeUndefined();
  });

  it('passes a real id straight through', () => {
    expect(realModelId('claude-opus-4-6')).toBe('claude-opus-4-6');
    expect(realModelId(undefined)).toBeUndefined();
  });
});

describe('stripNative1MSuffix', () => {
  it('removes a trailing [1m] suffix (case-insensitive)', () => {
    expect(stripNative1MSuffix('claude-sonnet-4-6[1m]')).toBe('claude-sonnet-4-6');
    expect(stripNative1MSuffix('claude-opus-4-8[1M]')).toBe('claude-opus-4-8');
    expect(stripNative1MSuffix('sonnet[1m]')).toBe('sonnet');
  });

  it('leaves a bare model id unchanged', () => {
    expect(stripNative1MSuffix('claude-opus-4-8')).toBe('claude-opus-4-8');
    expect(stripNative1MSuffix('')).toBe('');
  });
});

describe('hasNative1MSuffix', () => {
  it('detects the [1m] opt-in suffix', () => {
    expect(hasNative1MSuffix('claude-sonnet-4-6[1m]')).toBe(true);
    expect(hasNative1MSuffix('opus[1M]')).toBe(true);
  });

  it('is false for bare ids, empty, and undefined', () => {
    expect(hasNative1MSuffix('claude-sonnet-4-6')).toBe(false);
    expect(hasNative1MSuffix('')).toBe(false);
    expect(hasNative1MSuffix(undefined)).toBe(false);
  });
});

describe('isNative1MModel (capability gate — includes Sonnet)', () => {
  it('is true for Opus 4.6/4.7/4.8, Sonnet 4.6, aliases, and [1m] forms', () => {
    for (const m of [
      // Opus 5.5 has no dedicated entry — it must match via the claude-opus-5- prefix rule
      'claude-opus-5-5', 'claude-opus-5-5[1m]',
      'claude-opus-5', 'claude-opus-5[1m]',
      'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6',
      'claude-sonnet-4-6', 'claude-sonnet-4-6-20260101',
      'claude-sonnet-5', 'claude-sonnet-5[1m]',
      // Sonnet 5.5 has no dedicated entry — it must match via the claude-sonnet-5- prefix rule
      'claude-sonnet-5-5', 'claude-sonnet-5-5[1m]',
      'opus', 'sonnet', 'claude-sonnet-4-6[1m]', 'claude-opus-4-8[1m]',
      'claude-fable-5', 'claude-fable-5[1m]',
      // Haiku 5.5 (and the alias, which resolves to it since the 0.3.310 engine)
      'claude-haiku-5-5', 'claude-haiku-5-5[1m]', 'haiku',
    ]) {
      expect(isNative1MModel(m)).toBe(true);
    }
  });

  it('is false for non-1M models and undefined', () => {
    for (const m of [
      'claude-sonnet-4-5-20250929', 'claude-sonnet-4-20250514',
      'claude-opus-4-5-20251101', 'claude-haiku-4-5-20251001', '',
    ]) {
      expect(isNative1MModel(m)).toBe(false);
    }
    expect(isNative1MModel(undefined)).toBe(false);
  });
});

describe('isAutoNative1MModel (Opus family + Sonnet 5 — free on Max)', () => {
  it('is true for the Opus family + alias and Sonnet 5 (subscription-included 1M)', () => {
    for (const m of [
      'claude-opus-5-5', 'claude-opus-5-5[1m]',
      'claude-opus-5', 'claude-opus-5[1m]', 'claude-opus-5-20260724',
      'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6',
      'claude-opus-4-8-20260101', 'opus', 'claude-opus-4-8[1m]',
      'claude-sonnet-5', 'claude-sonnet-5[1m]', 'claude-sonnet-5-20260609',
      // Sonnet 5.5 rides the claude-sonnet-5- prefix rule (same-price successor, 1M native)
      'claude-sonnet-5-5', 'claude-sonnet-5-5[1m]',
      // The aliases resolve to the Claude 5 generation in the pinned engine binary,
      // whose 1M is subscription-included — so they auto-upgrade like the named ids.
      'sonnet', 'sonnet[1m]',
      // Haiku 5.5: 1M measured on a subscription with the 0.3.310 engine (2026-10-24)
      'claude-haiku-5-5', 'claude-haiku-5-5[1m]', 'haiku',
    ]) {
      expect(isAutoNative1MModel(m)).toBe(true);
    }
  });

  it('is false for Sonnet 4.6 (1M genuinely bills credits), Fable (Mythos-class, sent bare not [1m]), and non-1M models', () => {
    for (const m of [
      'claude-sonnet-4-6', 'claude-sonnet-4-6[1m]',
      'claude-fable-5', 'claude-fable-5[1m]',
      'claude-opus-4-5-20251101', 'claude-haiku-4-5-20251001', '',
    ]) {
      expect(isAutoNative1MModel(m)).toBe(false);
    }
    expect(isAutoNative1MModel(undefined)).toBe(false);
  });
});

describe('resolveEffectiveModel (engine-boundary suffix resolution)', () => {
  it('auto-applies [1m] for Opus family and Sonnet 5 (free on Max)', () => {
    expect(resolveEffectiveModel('claude-opus-5-5')).toBe('claude-opus-5-5[1m]');
    expect(resolveEffectiveModel('claude-opus-5')).toBe('claude-opus-5[1m]');
    expect(resolveEffectiveModel('claude-opus-4-8')).toBe('claude-opus-4-8[1m]');
    expect(resolveEffectiveModel('opus')).toBe('opus[1m]');
    expect(resolveEffectiveModel('claude-sonnet-5')).toBe('claude-sonnet-5[1m]');
    expect(resolveEffectiveModel('claude-sonnet-5[1m]')).toBe('claude-sonnet-5[1m]');
    expect(resolveEffectiveModel('claude-sonnet-5-5')).toBe('claude-sonnet-5-5[1m]');
  });

  it('leaves Sonnet 4.6 bare unless explicitly opted in (its 1M bills credits)', () => {
    expect(resolveEffectiveModel('claude-sonnet-4-6')).toBe('claude-sonnet-4-6');
    expect(resolveEffectiveModel('claude-sonnet-4-6[1m]')).toBe('claude-sonnet-4-6[1m]');
  });

  it('auto-applies [1m] to the bare aliases — they resolve to Claude 5 in the pinned binary', () => {
    expect(resolveEffectiveModel('sonnet')).toBe('sonnet[1m]');
    expect(resolveEffectiveModel('opus')).toBe('opus[1m]');
    expect(resolveEffectiveModel('claude-haiku-5-5')).toBe('claude-haiku-5-5[1m]');
  });

  it('sends the Plan-mode-dependent `haiku` alias bare — the engine has no 1M form for it (RU-01.1.2 v2 #14)', () => {
    // 2.1.310 refuses a live switch to `haiku[1m]` ("switches models in plan mode and has no 1M form").
    expect(resolveEffectiveModel('haiku')).toBe('haiku');
    expect(resolveEffectiveModel('haiku[1m]')).toBe('haiku');
    expect(resolveEffectiveModel('HAIKU')).toBe('HAIKU');
    // It still runs at 1M bare, so the meter keeps the 1M floor.
    expect(effectiveModelIs1M('haiku')).toBe(true);
    expect(effectiveModelIs1M('haiku[1m]')).toBe(true);
    // Everything else keeps today's names.
    expect(resolveEffectiveModel('opus')).toBe('opus[1m]');
    expect(resolveEffectiveModel('sonnet')).toBe('sonnet[1m]');
    expect(resolveEffectiveModel('claude-haiku-5-5[1m]')).toBe('claude-haiku-5-5[1m]');
  });

  it('sends Mythos-class models (Fable/Mythos) bare, stripping a legacy [1m] suffix', () => {
    expect(resolveEffectiveModel('claude-fable-5')).toBe('claude-fable-5');
    expect(resolveEffectiveModel('claude-fable-5[1m]')).toBe('claude-fable-5');
    expect(resolveEffectiveModel('claude-mythos-5')).toBe('claude-mythos-5');
  });

  it('is idempotent for already-suffixed and leaves non-1M models bare', () => {
    expect(resolveEffectiveModel('claude-opus-4-8[1m]')).toBe('claude-opus-4-8[1m]');
    expect(resolveEffectiveModel('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5-20251001');
  });

  it('passes through empty/undefined', () => {
    expect(resolveEffectiveModel('')).toBe('');
    expect(resolveEffectiveModel(undefined)).toBeUndefined();
  });
});

describe('effectiveModelIs1M', () => {
  it('is true for Opus auto, Sonnet 5 auto, both aliases, and explicit Sonnet 4.6 opt-in', () => {
    expect(effectiveModelIs1M('claude-opus-5')).toBe(true);
    expect(effectiveModelIs1M('claude-opus-4-8')).toBe(true);
    expect(effectiveModelIs1M('opus')).toBe(true);
    expect(effectiveModelIs1M('claude-sonnet-5')).toBe(true);
    expect(effectiveModelIs1M('claude-sonnet-5-5')).toBe(true);
    expect(effectiveModelIs1M('sonnet')).toBe(true);
    expect(effectiveModelIs1M('claude-sonnet-4-6[1m]')).toBe(true);
    expect(effectiveModelIs1M('sonnet[1m]')).toBe(true);
    expect(effectiveModelIs1M('claude-haiku-5-5')).toBe(true);
    expect(effectiveModelIs1M('haiku')).toBe(true);
  });

  it('is true for Mythos-class models even without a suffix (engine always runs them at 1M)', () => {
    expect(effectiveModelIs1M('claude-fable-5')).toBe(true);
    expect(effectiveModelIs1M('claude-fable-5[1m]')).toBe(true);
    expect(effectiveModelIs1M('claude-mythos-5')).toBe(true);
  });

  it('is false for bare Sonnet 4.6 and non-1M models', () => {
    expect(effectiveModelIs1M('claude-sonnet-4-6')).toBe(false);
    expect(effectiveModelIs1M('claude-haiku-4-5-20251001')).toBe(false);
    expect(effectiveModelIs1M(undefined)).toBe(false);
  });
});

describe('isCreditOnlyModel (billing gate — depends on model AND subscription tier)', () => {
  it('is true for Mythos 5 on every tier (always credit-billed)', () => {
    for (const m of ['claude-mythos-5', 'claude-mythos-5[1m]', 'mythos']) {
      for (const tier of ['max', 'pro', 'team premium', undefined, null]) {
        expect(isCreditOnlyModel(m, tier)).toBe(true);
      }
    }
  });

  it('is FALSE for Fable 5 on Max / Team Premium (included in the plan)', () => {
    for (const tier of ['max', 'Claude Max', 'MAX', 'team premium', 'Team Premium', 'enterprise premium']) {
      for (const m of ['claude-fable-5', 'claude-fable-5[1m]', 'fable']) {
        expect(isCreditOnlyModel(m, tier)).toBe(false);
      }
    }
  });

  it('is TRUE for Fable 5 on Pro / Team Standard (usage-credit access since 2026-07-20)', () => {
    for (const tier of ['pro', 'Claude Pro', 'team', 'free']) {
      for (const m of ['claude-fable-5', 'claude-fable-5[1m]', 'fable']) {
        expect(isCreditOnlyModel(m, tier)).toBe(true);
      }
    }
  });

  it('fails closed for Fable 5 on an unknown/missing tier (show the cost, never hide it)', () => {
    expect(isCreditOnlyModel('claude-fable-5')).toBe(true);
    expect(isCreditOnlyModel('claude-fable-5', undefined)).toBe(true);
    expect(isCreditOnlyModel('claude-fable-5', null)).toBe(true);
    expect(isCreditOnlyModel('claude-fable-5', '')).toBe(true);
  });

  it('is false for subscription-billed models on every tier, and for undefined', () => {
    for (const tier of ['max', 'pro', undefined]) {
      for (const m of ['claude-opus-5', 'claude-opus-4-8', 'claude-sonnet-4-6', 'claude-sonnet-4-6[1m]', 'claude-sonnet-5', 'claude-sonnet-5[1m]', 'opus', 'sonnet', 'haiku', '']) {
        expect(isCreditOnlyModel(m, tier)).toBe(false);
      }
      expect(isCreditOnlyModel(undefined, tier)).toBe(false);
    }
  });
});

describe('modelBillsToCreditsNow (cost signal — plan AND the model\'s own weekly cap)', () => {
  const fableCap = (utilization: number) => [{ modelName: 'Fable', utilization, reset: null }];

  it('is false on Max while Fable\'s own weekly allowance still has room', () => {
    expect(modelBillsToCreditsNow('claude-fable-5', 'max', fableCap(0))).toBe(false);
    expect(modelBillsToCreditsNow('claude-fable-5', 'max', fableCap(0.8))).toBe(false);
    expect(modelBillsToCreditsNow('claude-fable-5', 'max', fableCap(0.999))).toBe(false);
  });

  it('flips TRUE on Max once Fable\'s 50% weekly allowance is spent (credits from there on)', () => {
    expect(modelBillsToCreditsNow('claude-fable-5', 'max', fableCap(1))).toBe(true);
    expect(modelBillsToCreditsNow('claude-fable-5[1m]', 'max', fableCap(1.2))).toBe(true);
    expect(modelBillsToCreditsNow('fable', 'team premium', fableCap(1))).toBe(true);
  });

  it('stays TRUE on Pro regardless of any cap reading (never plan-covered)', () => {
    for (const cap of [fableCap(0), fableCap(1), undefined]) {
      expect(modelBillsToCreditsNow('claude-fable-5', 'pro', cap)).toBe(true);
    }
  });

  it('ignores an exhausted cap for models that are not plan-gated (overall limits hit every model equally)', () => {
    const opusCap = [{ modelName: 'Opus', utilization: 1, reset: null }];
    expect(modelBillsToCreditsNow('claude-opus-5', 'max', opusCap)).toBe(false);
    expect(modelBillsToCreditsNow('claude-sonnet-5', 'max', opusCap)).toBe(false);
  });

  it('falls back to the plan-level answer when no scoped cap is reported', () => {
    expect(modelBillsToCreditsNow('claude-fable-5', 'max', undefined)).toBe(false);
    expect(modelBillsToCreditsNow('claude-fable-5', 'max', [])).toBe(false);
    expect(modelBillsToCreditsNow('claude-fable-5', undefined, undefined)).toBe(true); // unknown tier → fail closed
  });

  it('does not match on an empty scope name, and returns false for no model', () => {
    expect(modelBillsToCreditsNow('claude-fable-5', 'max', [{ modelName: '', utilization: 1, reset: null }])).toBe(false);
    expect(modelBillsToCreditsNow(undefined, 'pro')).toBe(false);
  });

  // The scope label is the usage API's display name and the caller passes a model id — neither
  // side is contractually stable. A raw substring test would quietly stop matching (and drop
  // the credit warning) the day the API says "Fable 5" instead of "Fable".
  it('matches the scope label however the API spells it', () => {
    for (const modelName of ['Fable', 'fable', 'Fable 5', 'FABLE 5', 'Claude Fable 5', 'claude-fable-5']) {
      expect(modelBillsToCreditsNow('claude-fable-5', 'max', [{ modelName, utilization: 1, reset: null }])).toBe(true);
    }
  });

  it('does not let a generic or too-short scope label flag an unrelated model', () => {
    for (const modelName of ['Claude', 'C', '5', '-']) {
      expect(modelBillsToCreditsNow('claude-fable-5', 'max', [{ modelName, utilization: 1, reset: null }])).toBe(false);
    }
  });
});

describe('subscriptionIncludesPlanGatedModels (Max / Team Premium include Fable)', () => {
  it('is true for Max and any premium tier, in the shapes the tier string arrives in', () => {
    for (const t of ['max', 'MAX', 'Claude Max', 'max_20x', 'team premium', 'Team Premium', 'enterprise premium']) {
      expect(subscriptionIncludesPlanGatedModels(t)).toBe(true);
    }
  });

  it('is false for Pro / Team Standard / free and for a missing tier (fail closed)', () => {
    for (const t of ['pro', 'Claude Pro', 'team', 'free', '', undefined, null]) {
      expect(subscriptionIncludesPlanGatedModels(t)).toBe(false);
    }
  });
});

describe('isMythosClassModel (engine gate — always 1M, sent bare)', () => {
  it('is true for Fable 5 and Mythos 5 ids, aliases, and [1m] forms', () => {
    for (const m of ['claude-fable-5', 'claude-fable-5[1m]', 'fable', 'claude-mythos-5', 'mythos']) {
      expect(isMythosClassModel(m)).toBe(true);
    }
  });

  it('is false for Opus/Sonnet/Haiku and undefined', () => {
    for (const m of ['claude-opus-5', 'claude-opus-4-8', 'claude-sonnet-5', 'claude-sonnet-5[1m]', 'opus', 'sonnet', 'haiku', '']) {
      expect(isMythosClassModel(m)).toBe(false);
    }
    expect(isMythosClassModel(undefined)).toBe(false);
  });
});

describe('correctContextWindow', () => {
  it('bumps an under-reported window to 1M only when is1M', () => {
    expect(correctContextWindow(200_000, true)).toBe(1_000_000);
    expect(correctContextWindow(200_000, false)).toBe(200_000);
  });

  it('never shrinks a window already larger than 1M', () => {
    expect(correctContextWindow(1_200_000, true)).toBe(1_200_000);
    expect(correctContextWindow(1_200_000, false)).toBe(1_200_000);
  });
});

describe('getCodexContextUsagePercent (mirrors codex-rs percent_of_context_window_remaining)', () => {
  it('subtracts the 12K baseline from BOTH used and window', () => {
    // used = 68,801 − 12,000 = 56,801; effective = 258,400 − 12,000 = 246,400 → 23%
    expect(getCodexContextUsagePercent(68_801, 258_400)).toBe(23);
  });

  it('clamps below-baseline usage to 0% and a tiny window to 0%', () => {
    expect(getCodexContextUsagePercent(5_000, 258_400)).toBe(0);
    expect(getCodexContextUsagePercent(50_000, CODEX_BASELINE_TOKENS)).toBe(0);
  });

  it('caps at 100%', () => {
    expect(getCodexContextUsagePercent(999_999, 258_400)).toBe(100);
  });
});

describe('getContextRingPercent (provider-aware — the one ring formula)', () => {
  const usage = {
    inputTokens: 50_000,
    outputTokens: 1_000,
    cacheCreationInputTokens: 2_000,
    cacheReadInputTokens: 8_000,
    contextWindow: 200_000,
  };

  it('claude: input-side tokens over the reserve-adjusted window (output excluded)', () => {
    expect(getContextRingPercent(usage, 'claude')).toBe(getContextUsagePercent(60_000, 200_000));
    expect(getContextRingPercent(usage)).toBe(getContextRingPercent(usage, 'claude')); // default
  });

  it('codex: last-call total INCLUDING output, baseline-adjusted', () => {
    expect(getContextRingPercent({ ...usage, contextWindow: 258_400 }, 'codex'))
      .toBe(getCodexContextUsagePercent(61_000, 258_400));
  });
});

describe('resolveEngineMode (ISSUE-132 — CLI transmission mode blocked)', () => {
  it('keeps the override > global > default precedence for sdk', () => {
    expect(resolveEngineMode('sdk', undefined)).toBe('sdk');
    expect(resolveEngineMode(undefined, 'sdk')).toBe('sdk');
    expect(resolveEngineMode(undefined, undefined)).toBe('sdk');
    expect(resolveEngineMode(null, null)).toBe('sdk');
  });

  it('reads a stored cli back as sdk from either link of the chain', () => {
    expect(CLI_ENGINE_MODE_BLOCKED).toBe(true);
    expect(resolveEngineMode('cli', undefined)).toBe('sdk');
    expect(resolveEngineMode(undefined, 'cli')).toBe('sdk');
    expect(resolveEngineMode('cli', 'cli')).toBe('sdk');
    // Precedence still applies BEFORE the block: an sdk override over a cli global
    // was already sdk, and a cli override over an sdk global is blocked to sdk.
    expect(resolveEngineMode('sdk', 'cli')).toBe('sdk');
    expect(resolveEngineMode('cli', 'sdk')).toBe('sdk');
  });
});

describe('engine with 1M context turned off (RU-01.1.2 v2 verify9 신규-A)', () => {
  const off = { engine1MDisabled: true };

  it('sends every model bare — the engine rejects any [1m] alias then', () => {
    expect(resolveEffectiveModel('opus', off)).toBe('opus');
    expect(resolveEffectiveModel('sonnet', off)).toBe('sonnet');
    expect(resolveEffectiveModel('haiku', off)).toBe('haiku');
    expect(resolveEffectiveModel('claude-opus-5-5', off)).toBe('claude-opus-5-5');
    expect(resolveEffectiveModel('claude-sonnet-5-5', off)).toBe('claude-sonnet-5-5');
    expect(resolveEffectiveModel('claude-haiku-5-5', off)).toBe('claude-haiku-5-5');
    expect(resolveEffectiveModel('claude-sonnet-4-6[1m]', off)).toBe('claude-sonnet-4-6');
  });

  it('never reports a 1M window', () => {
    for (const model of ['opus', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-sonnet-4-6[1m]', 'claude-fable-5']) {
      expect(effectiveModelIs1M(model, off)).toBe(false);
    }
  });

  it('keeps today\'s names when 1M is on', () => {
    const on = { engine1MDisabled: false };
    expect(resolveEffectiveModel('opus', on)).toBe('opus[1m]');
    expect(resolveEffectiveModel('claude-sonnet-5-5', on)).toBe('claude-sonnet-5-5[1m]');
    expect(effectiveModelIs1M('opus', on)).toBe(true);
  });
});
