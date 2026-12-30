/**
 * Story 41.3 (Task 5.5) — parseCodexError double-decode + SDKError code mapping.
 * The model-rejection envelope is the live capture from run4-exec-model-reject.jsonl
 * (see tests/integration/codex-upstream-contract.md "Error event envelope").
 * fixtures/codex-run11-invalid-effort.jsonl holds the two invalid-effort frames copied from the
 * private run11-effort-probe.jsonl capture, so the test also runs from the public repository.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseCodexError, decodeCodexErrorMessage, isCodexModelRejection, CodexInvalidRequestError, codexWriterLockThreadId, codexToolFailureReason } from '../codexErrors.js';
import { CodexRpcError } from '../../services/codexAppServerClient.js';
import { SDKError, SDKErrorCode } from '../errors.js';

// Verbatim double-encoded payload from the run4 capture
const MODEL_REJECT_MESSAGE =
  '{"detail":"The \'gpt-5.3-codex\' model is not supported when using Codex with a ChatGPT account."}';

describe('decodeCodexErrorMessage', () => {
  it('decodes the double-encoded {"detail": …} wrapper', () => {
    expect(decodeCodexErrorMessage(MODEL_REJECT_MESSAGE)).toBe(
      "The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account."
    );
  });

  it('falls back to the raw string when the inner parse fails', () => {
    expect(decodeCodexErrorMessage('{broken json')).toBe('{broken json');
    expect(decodeCodexErrorMessage('plain error text')).toBe('plain error text');
  });

  it('falls back when the inner JSON has no detail field', () => {
    expect(decodeCodexErrorMessage('{"code":500}')).toBe('{"code":500}');
  });
});

describe('parseCodexError', () => {
  it.each([
    [401, SDKErrorCode.AUTHENTICATION_ERROR],
    [429, SDKErrorCode.RATE_LIMIT_EXCEEDED],
    [503, SDKErrorCode.NETWORK_ERROR],
  ])('preserves HTTP %s classification after unwrapping the display message', (status, code) => {
    const parsed = parseCodexError({ message: JSON.stringify({ error: { message: 'Request failed' }, status }) });
    expect(parsed.code).toBe(code);
    expect(parsed.message).toBe('Request failed');
  });

  it.each(['error', 'turn/completed'])('decodes the run11 invalid-effort %s envelope', (method) => {
    const frames = readFileSync(new URL('./fixtures/codex-run11-invalid-effort.jsonl', import.meta.url), 'utf8')
      .trim().split(/\r?\n/).map((line) => JSON.parse(line));
    const frame = frames.find((row) => row.msg?.method === method &&
      (row.msg.params?.error?.message ?? row.msg.params?.turn?.error?.message ?? '').includes("Invalid value: 'bogus'"));
    expect(frame).toBeDefined();
    const envelope = frame.msg.params.error ?? frame.msg.params.turn.error;
    const upstreamMessage = JSON.parse(envelope.message).error.message;
    const parsed = parseCodexError(envelope);

    expect(parsed.code).toBe(SDKErrorCode.INVALID_REQUEST);
    expect(parsed.message).toBe(upstreamMessage);
  });

  it('maps the run4 model-rejection envelope to INVALID_REQUEST with the decoded detail', () => {
    const err = parseCodexError({
      message: MODEL_REJECT_MESSAGE,
      codexErrorInfo: 'other',
      additionalDetails: null,
    });
    expect(err.code).toBe(SDKErrorCode.INVALID_REQUEST);
    expect(err.message).toBe(
      "The 'gpt-5.3-codex' model is not supported when using Codex with a ChatGPT account."
    );
  });

  it('maps auth-flavored details to AUTHENTICATION_ERROR (AC4 mid-session auth expiry)', () => {
    const err = parseCodexError({ message: '{"detail":"Token expired, please login again"}' });
    expect(err.code).toBe(SDKErrorCode.AUTHENTICATION_ERROR);

    const err2 = parseCodexError({ message: '{"detail":"401 Unauthorized"}' });
    expect(err2.code).toBe(SDKErrorCode.AUTHENTICATION_ERROR);
  });

  it('maps rate-limit details to RATE_LIMIT_EXCEEDED', () => {
    const err = parseCodexError({ message: '{"detail":"Rate limit reached for codex"}' });
    expect(err.code).toBe(SDKErrorCode.RATE_LIMIT_EXCEEDED);
  });

  it('does not read status codes out of a request id (RU-08 v2 #10)', () => {
    const generic = (id: string) =>
      'An error occurred while processing your request. You can retry your request, or contact us ' +
      `through our help center at help.openai.com if the error persists. Please include the request ID ${id} in your message.`;
    expect(parseCodexError({ message: generic('9f3c2a10-4291-4b8e-a401-7d2e6f0c1b55') }).code).toBe(SDKErrorCode.UNKNOWN);
    expect(parseCodexError({ message: generic('req_a4291b') }).code).toBe(SDKErrorCode.UNKNOWN);
    // A real status still classifies, and the delay is the number after "retry".
    const limited = parseCodexError({ message: '429 Too Many Requests: retry after 17 seconds' });
    expect(limited.code).toBe(SDKErrorCode.RATE_LIMIT_EXCEEDED);
    expect(limited.retryAfter).toBe(17);
    expect(parseCodexError({ message: 'HTTP 503 from upstream' }).code).toBe(SDKErrorCode.NETWORK_ERROR);
  });

  it('maps connectivity details to NETWORK_ERROR', () => {
    const err = parseCodexError({ message: 'stream disconnected before completion' });
    expect(err.code).toBe(SDKErrorCode.NETWORK_ERROR);
  });

  it('maps interrupt/abort details to ABORTED', () => {
    const err = parseCodexError({ message: '{"detail":"Turn was interrupted"}' });
    expect(err.code).toBe(SDKErrorCode.ABORTED);
  });

  it('falls back to UNKNOWN for unclassified envelopes and non-objects', () => {
    expect(parseCodexError({ message: 'something odd happened' }).code).toBe(SDKErrorCode.UNKNOWN);
    expect(parseCodexError(undefined).code).toBe(SDKErrorCode.UNKNOWN);
    expect(parseCodexError('raw string failure').message).toBe('raw string failure');
  });

  it('passes through Error instances as originalError', () => {
    const cause = new Error('ECONNREFUSED 127.0.0.1');
    const err = parseCodexError(cause);
    expect(err.code).toBe(SDKErrorCode.NETWORK_ERROR);
    expect(err.originalError).toBe(cause);
  });
});

describe('isCodexModelRejection', () => {
  it('matches the classified run4 model-rejection error', () => {
    const err = parseCodexError({ message: MODEL_REJECT_MESSAGE, codexErrorInfo: 'other' });
    expect(isCodexModelRejection(err)).toBe(true);
  });

  it('rejects other INVALID_REQUEST errors and other codes mentioning models', () => {
    // INVALID_REQUEST but not model-flavored
    expect(isCodexModelRejection(new SDKError('invalid sandbox policy value', SDKErrorCode.INVALID_REQUEST))).toBe(false);
    // model-flavored but not INVALID_REQUEST
    expect(isCodexModelRejection(new SDKError('model is not supported here', SDKErrorCode.UNKNOWN))).toBe(false);
    expect(isCodexModelRejection(new SDKError('model unsupported', SDKErrorCode.AUTHENTICATION_ERROR))).toBe(false);
  });

  // RU-08 v2 #52 — [observed] 0.164.0 hands the model API's 400 body over verbatim
  // (RU-08.verify54.v2 ⓒ). A rejected reasoning effort names the model too, but
  // picking another model does not fix it.
  const EFFORT_SENTENCE =
    "Unsupported value: 'minimal' is not supported with the 'gpt-6-luna' model. Supported values are: 'low', 'medium', 'high', and 'xhigh'.";
  const EFFORT_REJECT_BODY = JSON.stringify({
    error: { message: EFFORT_SENTENCE, type: 'invalid_request_error', param: 'reasoning.effort', code: 'unsupported_value' },
  });

  it('RU-08 v2 #52: a reasoning-effort value rejection is not a model rejection', () => {
    const err = parseCodexError({ message: EFFORT_REJECT_BODY, codexErrorInfo: 'other', additionalDetails: null });
    expect(err.code).toBe(SDKErrorCode.INVALID_REQUEST);
    expect(err.message).toBe(EFFORT_SENTENCE);
    expect(err).toBeInstanceOf(CodexInvalidRequestError);
    expect((err as CodexInvalidRequestError).upstream).toEqual({
      param: 'reasoning.effort',
      code: 'unsupported_value',
      type: 'invalid_request_error',
    });
    expect(isCodexModelRejection(err)).toBe(false);
  });

  it('RU-08 v2 #52: the same sentence without the body fields is still not a model rejection', () => {
    expect(isCodexModelRejection(parseCodexError({ message: EFFORT_SENTENCE }))).toBe(false);
    expect(isCodexModelRejection(parseCodexError({ message: JSON.stringify({ error: { message: EFFORT_SENTENCE } }) }))).toBe(false);
  });

  it('RU-08 v2 #52: the body field decides — a refused model param is a model rejection, a refused other param is not', () => {
    const modelParam = parseCodexError({
      message: JSON.stringify({ error: { message: "The model 'x' is not supported.", param: 'model', code: 'model_not_found' } }),
    });
    expect(isCodexModelRejection(modelParam)).toBe(true);
    const otherParam = parseCodexError({
      message: JSON.stringify({ error: { message: "'verbosity' is not supported with this model.", param: 'text.verbosity' } }),
    });
    expect(isCodexModelRejection(otherParam)).toBe(false);
  });

  it('RU-08 v2 #52: the account model rejection keeps its hint (verbatim 400 body)', () => {
    const err = parseCodexError({ message: MODEL_REJECT_MESSAGE, codexErrorInfo: 'other', additionalDetails: null });
    expect(isCodexModelRejection(err)).toBe(true);
  });
});

describe('RU-08 v2 #19: thread writer lock refusal', () => {
  const THREAD = '01a1803a-f634-7a01-807e-e52d5078f043';
  const UPSTREAM = `thread ${THREAD} already has an active writer`;

  it('a resume the lock refused gets its own code and keeps the thread in its text', () => {
    const err = parseCodexError(new CodexRpcError('thread/resume', { code: -32603, message: UPSTREAM }));
    expect(err.code).toBe(SDKErrorCode.CODEX_WRITER_LOCKED);
    expect(err.message).toBe(`Codex RPC thread/resume failed: ${UPSTREAM}`);
    expect(codexWriterLockThreadId(err.message)).toBe(THREAD);
  });

  it('also through a double-encoded envelope', () => {
    const err = parseCodexError({ message: JSON.stringify({ detail: UPSTREAM }) });
    expect(err.code).toBe(SDKErrorCode.CODEX_WRITER_LOCKED);
    expect(codexWriterLockThreadId(err.message)).toBe(THREAD);
  });

  it('other texts are not a writer lock', () => {
    expect(codexWriterLockThreadId('the writer is active')).toBeNull();
    expect(codexWriterLockThreadId('thread  already has an active writer')).toBeNull();
    expect(parseCodexError({ message: 'connection reset' }).code).not.toBe(SDKErrorCode.CODEX_WRITER_LOCKED);
  });
});

// RU-08 v2 #42 — a command that outlived its wait (`yield_time_ms`) and was
// stopped at the turn's end is not one someone interrupted.
describe('codexToolFailureReason — a command still running at the turn end', () => {
  const killed = { type: 'commandExecution', status: 'failed', exitCode: -1 };

  it('names the turn end when the command had come back still running', () => {
    expect(codexToolFailureReason(killed, { yielded: true })).toBe('Still running when the turn ended, so it was stopped.');
    expect(codexToolFailureReason({ type: 'CommandExecution', status: 'failed', exit_code: null }, { yielded: true }))
      .toBe('Still running when the turn ended, so it was stopped.');
  });

  it('controls: without the fact it reads as interrupted; a real exit code and a decline win either way', () => {
    expect(codexToolFailureReason(killed)).toBe('Ended without output or an exit code — the command was interrupted.');
    expect(codexToolFailureReason({ ...killed, exitCode: 137 }, { yielded: true })).toBe('Exit code: 137');
    expect(codexToolFailureReason({ ...killed, status: 'declined' }, { yielded: true })).toBe('Declined — the call did not run.');
  });
});

describe('parseCodexError — the engine\'s own error kind decides first (codexErrorInfo, 0.177.4)', () => {
  it('a 429 whose sentence says only "Reconnecting…" is a limit, from the transport variant\'s status', () => {
    const err = parseCodexError({
      message: 'Reconnecting... 5/5',
      codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
    });
    expect(err.code).toBe(SDKErrorCode.RATE_LIMIT_EXCEEDED);
  });

  it('named limit kinds are limits, whatever the sentence', () => {
    for (const kind of ['usageLimitExceeded', 'rateLimitExceeded', 'apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded']) {
      expect(parseCodexError({ message: 'Something went wrong.', codexErrorInfo: kind }).code).toBe(SDKErrorCode.RATE_LIMIT_EXCEEDED);
    }
  });

  it('unauthorized and a 401/403 status are auth; a 5xx status is network', () => {
    expect(parseCodexError({ message: 'x', codexErrorInfo: 'unauthorized' }).code).toBe(SDKErrorCode.AUTHENTICATION_ERROR);
    expect(parseCodexError({ message: 'x', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } }).code).toBe(SDKErrorCode.AUTHENTICATION_ERROR);
    expect(parseCodexError({ message: 'x', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } } }).code).toBe(SDKErrorCode.NETWORK_ERROR);
  });

  it('modelNotFound is the model rejection the how-to-fix hint follows, in the plain-sentence shape', () => {
    const err = parseCodexError({ message: 'The requested model is not available for your account.', codexErrorInfo: 'modelNotFound' });
    expect(err.code).toBe(SDKErrorCode.INVALID_REQUEST);
    expect(isCodexModelRejection(err)).toBe(true);
  });

  it('a kind it does not classify by leaves the sentence to decide', () => {
    expect(parseCodexError({ message: 'rate limit reached', codexErrorInfo: 'other' }).code).toBe(SDKErrorCode.RATE_LIMIT_EXCEEDED);
    expect(parseCodexError({ message: 'boom', codexErrorInfo: { httpConnectionFailed: { httpStatusCode: null } } }).code).toBe(SDKErrorCode.UNKNOWN);
  });
});
