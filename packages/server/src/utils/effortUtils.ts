/**
 * Effort Utilities
 * Shared resolution of ThinkingEffort levels against model capabilities.
 */

import type { ThinkingEffort } from '@hammoc/shared';

/**
 * Clamp unsupported effort levels:
 *   · 'max'   → 'high' unless model supports it (Opus 4.6+, Sonnet 4.6, Sonnet 5, Haiku 5)
 *   · 'xhigh' → 'high' unless model supports it (Opus 4.7+, Sonnet 5, Haiku 5, Fable)
 * Other levels pass through unchanged.
 *
 * No model (undefined or '') = the engine's own default model — a
 * current-generation model (Opus 5.5 as of the bundled 2.1.310 binary) with the
 * full effort range. Clamping here silently downgraded a user's 'max'/'xhigh'
 * to 'high' on every model-less send (browser "Default" model, queue runs
 * without @model).
 */
export function clampEffortForModel(effort: ThinkingEffort | undefined, model: string | undefined): ThinkingEffort | undefined {
  if (!effort) return effort;
  if (!model) return effort;
  const supportsMax =
    model === 'opus' || model === 'sonnet' || model === 'haiku' ||
    model.includes('opus-5') || model.includes('opus-4-6') || model.includes('opus-4-7') || model.includes('opus-4-8') || model.includes('sonnet-4-6') ||
    model.includes('sonnet-5') || model.includes('haiku-5') || model.includes('fable');
  // The bare aliases resolve to the Claude 5.x generation in the pinned engine binary
  // (0.3.357 engine: opus -> claude-opus-5-6, sonnet -> claude-sonnet-5-6, and since the
  // 0.3.310 engine haiku -> claude-haiku-5-5), which supports xhigh.
  const supportsXHigh =
    model === 'opus' || model === 'sonnet' || model === 'haiku' ||
    model.includes('opus-5') || model.includes('opus-4-7') || model.includes('opus-4-8') || model.includes('sonnet-5') || model.includes('haiku-5') || model.includes('fable');
  if (effort === 'max' && !supportsMax) return 'high';
  if (effort === 'xhigh' && !supportsXHigh) return 'high';
  return effort;
}

/**
 * Whether the model supports Anthropic's adaptive thinking mode
 * (`thinking: { type: 'adaptive' }`). Opus 4.7+, Sonnet 5 and Haiku 5.5 require adaptive
 * (manual `budget_tokens` returns a 400 — on Haiku 5.5 the 0.3.286 engine accepted it but the
 * thinking came back empty); Opus 4.6 and Sonnet 4.6 accept adaptive as the recommended
 * mode. The bare aliases are adaptive too — `haiku` resolves to Haiku 5.5 since the 0.3.310
 * engine. Older models (Sonnet 4.5, Opus 4.5, Haiku 4.5, Sonnet 4, etc.) do NOT support
 * adaptive and must stay on the legacy `maxThinkingTokens` path.
 *
 * No model (undefined or '') = the engine's own default model, which is
 * adaptive-capable (Opus 5.5 as of the bundled 2.1.310 binary). Returning false
 * here dropped the explicit `thinking.display: 'summarized'` opt-in on every
 * model-less send, so the API's 'omitted' default (Opus 4.7+) streamed
 * empty-text thinking blocks — blank ThinkingBlock UI in the browser and in
 * every queue run without an @model directive.
 */
export function supportsAdaptiveThinking(model: string | undefined): boolean {
  if (!model) return true;
  return (
    model === 'opus' || model === 'sonnet' || model === 'haiku' ||
    model.includes('opus-5') || model.includes('opus-4-6') || model.includes('opus-4-7') || model.includes('opus-4-8') || model.includes('sonnet-4-6') ||
    model.includes('sonnet-5') || model.includes('haiku-5') || model.includes('fable')
  );
}
