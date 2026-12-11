import { describe, it, expect } from 'vitest';
import { GIT_ERRORS } from '../git.js';

describe('GIT_ERRORS', () => {
  // RU-12.1.2 v2 #4: the web client reads every 401 as "Hammoc session expired" and logs
  // the user out — a Git remote refusing its credentials must answer something else.
  it('does not answer a Git remote auth failure with 401', () => {
    expect(GIT_ERRORS.GIT_AUTH_FAILED.httpStatus).not.toBe(401);
    expect(GIT_ERRORS.GIT_AUTH_FAILED.httpStatus).toBe(403);
  });
});
