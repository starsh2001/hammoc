import { describe, it, expect, vi } from 'vitest';
import { navigateToFixSession } from '../harnessFixNavigation';

vi.mock('../uuid', () => ({
  generateUUID: () => 'test-uuid-1234',
}));

describe('navigateToFixSession', () => {
  it('navigates to a new session with a snippet task param', () => {
    const navigate = vi.fn();
    navigateToFixSession(navigate, 'my-project', 'fix-lint-url-invalid', [
      '/path/to/file.json',
      'URL is missing protocol',
    ]);
    expect(navigate).toHaveBeenCalledTimes(1);
    const url = navigate.mock.calls[0][0] as string;
    expect(url).toContain('/project/my-project/session/');
    expect(url).toContain('test-uuid-1234');
    expect(url).toContain('task=');
    const params = new URLSearchParams(url.split('?')[1]);
    const task = params.get('task')!;
    expect(task).toContain('%fix-lint-url-invalid');
    expect(task).toContain('"/path/to/file.json"');
    expect(task).toContain('"URL is missing protocol"');
  });

  it('handles empty args', () => {
    const navigate = vi.fn();
    navigateToFixSession(navigate, 'proj', 'fix-malformed-skill');
    const url = navigate.mock.calls[0][0] as string;
    const params = new URLSearchParams(url.split('?')[1]);
    expect(params.get('task')).toBe('%fix-malformed-skill');
  });

  it('escapes backslashes and quotes in args', () => {
    const navigate = vi.fn();
    navigateToFixSession(navigate, 'proj', 'fix-lint-yaml-parse-error', [
      'C:\\Users\\test\\SKILL.md',
      'missing "name" field',
    ]);
    const url = navigate.mock.calls[0][0] as string;
    const params = new URLSearchParams(url.split('?')[1]);
    const task = params.get('task')!;
    expect(task).toContain('"C:\\\\Users\\\\test\\\\SKILL.md"');
    expect(task).toContain('"missing \\"name\\" field"');
  });

  it('encodes the session ID in the URL path', () => {
    const navigate = vi.fn();
    navigateToFixSession(navigate, 'proj', 'fix-test', ['arg1']);
    const url = navigate.mock.calls[0][0] as string;
    expect(url).toContain(encodeURIComponent('test-uuid-1234'));
  });
});
