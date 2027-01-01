import type { LintRuleId } from '@hammoc/shared';
import { createNewSessionId } from './createdSessions';

export const LINT_RULE_SNIPPET: Readonly<Record<LintRuleId, string>> = {
  'naming/duplicate-across-sources': 'fix-lint-duplicate-name',
  'hook/matcher-regex-invalid': 'fix-lint-regex-invalid',
  'parse/yaml-json-error': 'fix-lint-yaml-parse-error',
  'mcp/command-not-on-path': 'fix-lint-command-not-on-path',
  'mcp/url-invalid': 'fix-lint-url-invalid',
  'agent/tools-non-standard': 'fix-lint-tools-non-standard',
  'hook/env-var-undefined': 'fix-lint-env-var-undefined',
};

function quoteArg(arg: string): string {
  const escaped = arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

export function navigateToFixSession(
  navigate: (path: string) => void,
  projectSlug: string,
  snippetName: string,
  args: string[] = [],
): void {
  const newSessionId = createNewSessionId();
  const task = [`%${snippetName}`, ...args.map(quoteArg)].join(' ');
  const params = new URLSearchParams({ task });
  navigate(
    `/project/${projectSlug}/session/${encodeURIComponent(newSessionId)}?${params.toString()}`,
  );
}
