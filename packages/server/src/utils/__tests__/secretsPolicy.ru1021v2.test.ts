/**
 * RU-10.2.1 v2 verdict regressions for the secret heuristics and the export
 * policy: #6 prefixed key families, #8 long ENV references, #13 names shared
 * across cards, #14 the `Bearer ` scheme kept outside the placeholder.
 */

import { describe, it, expect } from 'vitest';
import { randomBytes } from 'crypto';
import { detectSecretsInText, detectSecretsInValue } from '../secretHeuristic.js';
import {
  applyPolicyToText,
  applyPolicyToValue,
  PlaceholderNameRegistry,
} from '../applySecretsPolicy.js';

function base64url(n: number): string {
  return randomBytes(n).toString('base64url');
}

describe('secret heuristics — RU-10.2.1 v2', () => {
  it('#6 detects every sk-ant- / sk-proj- key, not a share of them', () => {
    for (let i = 0; i < 300; i += 1) {
      const ant = `sk-ant-api03-${base64url(70)}AA`;
      const proj = `sk-proj-${base64url(120)}`;
      expect(detectSecretsInText(`KEY=${ant}`).matched).toBe(true);
      expect(detectSecretsInValue({ env: { K: proj } }).matched).toBe(true);
    }
  });

  it('#6 the placeholder replaces the whole prefixed key', () => {
    const key = `sk-ant-api03-${base64url(70)}AA`;
    const r = applyPolicyToText({ policy: 'placeholder', domain: 'agent', cardName: 'a', text: `key: ${key}` });
    expect(r.text).toBe('key: ${AGENT_A_TOKEN}');
  });

  it('#8 a long high-entropy ENV reference is left intact', () => {
    const text = 'use ${AZUREOPENAIKEYPRODUCTION2026EASTUS} here';
    expect(detectSecretsInText(text).matched).toBe(false);
    const r = applyPolicyToText({ policy: 'placeholder', domain: 'agent', cardName: 'reviewer', text });
    expect(r.text).toBe(text);
    expect(r.replacedCount).toBe(0);
  });

  it('#8 a secret next to an ENV reference is replaced without touching the reference', () => {
    const text = 'Authorization ${HOST_PREFIX} sk-AbcDEF1234567890ghijklMNOPqrst';
    const r = applyPolicyToText({ policy: 'placeholder', domain: 'agent', cardName: 'reviewer', text });
    expect(r.text).toBe('Authorization ${HOST_PREFIX} ${AGENT_REVIEWER_TOKEN}');
  });

  it('#13 one registry across calls gives different secrets different names', () => {
    const names = new PlaceholderNameRegistry();
    const a = applyPolicyToText({ policy: 'placeholder', domain: 'command', cardName: 'deploy-prod', text: 'sk-AAAAbbbbCCCCdddd1111eeee', names });
    const b = applyPolicyToText({ policy: 'placeholder', domain: 'command', cardName: 'deploy_prod', text: 'sk-ZZZZyyyyXXXXwwww9999vvvv', names });
    expect(a.text).toBe('${COMMAND_DEPLOY_PROD_TOKEN}');
    expect(b.text).toBe('${COMMAND_DEPLOY_PROD_TOKEN_2}');
  });

  it('#14 the value path swaps only the secret part', () => {
    const r = applyPolicyToValue({
      policy: 'placeholder',
      domain: 'mcp',
      cardName: 'gh',
      value: { headers: { Authorization: 'Bearer ghp_AbcdefghIJKLMNOP1234' }, args: ['--token=sk-AbcDEF1234567890ghijklMNOPqrst'] },
    });
    const v = r.value as { headers: { Authorization: string }; args: string[] };
    expect(v.headers.Authorization).toBe('Bearer ${BEARER_TOKEN_GH}');
    expect(v.args[0]).toBe('--token=${GH_0}');
  });
});
