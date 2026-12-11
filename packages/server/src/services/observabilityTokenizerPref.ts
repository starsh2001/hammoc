/**
 * Story 61.10: the observability panel's global tokenizer preference (Story 31.3 AC-B4) —
 * moved out of the observability controller so GET / PUT /api/harness/observability/tokenizer-pref
 * and the Hammoc MCP harness tools read and save it by the same code. No broadcast (unchanged).
 */

import {
  OBSERVABILITY_TOKENIZER_DEFAULT,
  OBSERVABILITY_TOKENIZER_OPTIONS,
  type ObservabilityTokenizer,
} from '@hammoc/shared';
import { preferencesService } from './preferencesService.js';

export interface TokenizerPrefView {
  tokenizer: ObservabilityTokenizer;
  options: ObservabilityTokenizer[];
}

export async function readTokenizerPref(): Promise<TokenizerPrefView> {
  const prefs = await preferencesService.readPreferences();
  return {
    tokenizer: prefs.observabilityTokenizer ?? OBSERVABILITY_TOKENIZER_DEFAULT,
    options: [...OBSERVABILITY_TOKENIZER_OPTIONS],
  };
}

/** Persist one of the active options (the caller's schema already refused a reserved tier). */
export async function saveTokenizerPref(tokenizer: ObservabilityTokenizer): Promise<TokenizerPrefView> {
  await preferencesService.writePreferences({ observabilityTokenizer: tokenizer });
  return { tokenizer, options: [...OBSERVABILITY_TOKENIZER_OPTIONS] };
}
