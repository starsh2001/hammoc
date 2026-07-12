import { useTranslation } from 'react-i18next';
import { LINT_RULE_I18N_KEY, type LintIssue, type LintRuleId } from '@hammoc/shared';

interface Props {
  issues: LintIssue[];
  onActivate: (issue: LintIssue) => void;
  onFix?: (issue: LintIssue) => void;
  onOpenRulePreferences?: (ruleId: LintRuleId) => void;
}

function describeLocation(issue: LintIssue): string {
  if (issue.location.kind === 'line') {
    return `line ${issue.location.line}`;
  }
  return issue.location.path.join('.');
}

export function LintIssueList({ issues, onActivate, onFix, onOpenRulePreferences }: Props) {
  const { t } = useTranslation('settings');

  if (issues.length === 0) {
    return (
      <div
        data-testid="lint-issue-list-empty"
        className="rounded border border-dashed border-gray-300 dark:border-gray-700 p-3 text-sm text-gray-500 dark:text-gray-400"
      >
        {t('harness.tools.lint.listEmpty')}
      </div>
    );
  }

  return (
    <div
      data-testid="lint-issue-list"
      className="rounded border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/40"
    >
      <div className="px-3 py-2 text-xs font-semibold uppercase tracking-wide text-gray-600 dark:text-gray-300 border-b border-gray-200 dark:border-gray-700">
        {t('harness.tools.lint.listTitle', { count: issues.length })}
      </div>
      <ul className="divide-y divide-gray-200 dark:divide-gray-700">
        {issues.map((issue, idx) => {
          const ruleI18nKey = LINT_RULE_I18N_KEY[issue.ruleId];
          const ruleTitle = t(`harness.tools.lint.rule.${ruleI18nKey}.title`, {
            defaultValue: issue.ruleId,
          });
          const message = t(issue.messageI18nKey, {
            ...(issue.messageI18nVars ?? {}),
            defaultValue: ruleTitle,
          });
          const dot =
            issue.severity === 'error' ? 'bg-red-600' : 'bg-amber-500';
          const isPathRule = issue.ruleId === 'mcp/command-not-on-path';
          const pathNotice = isPathRule
            ? t('harness.tools.lint.rule.mcpCommandNotOnPath.serverPathNotice', {
                defaultValue: '',
              })
            : '';

          const isPlugin = issue.cardScope === 'plugin';
          const isSkillDomain = issue.cardDomain === 'skill';
          const fixDisabled = isPlugin && !isSkillDomain;

          return (
            <li key={`${issue.ruleId}-${idx}`} className="flex flex-col">
              <div className="flex w-full items-start gap-2 px-3 py-2 text-sm hover:bg-gray-100 dark:hover:bg-gray-800/60">
                <button
                  type="button"
                  onClick={() => onActivate(issue)}
                  className="flex flex-1 min-w-0 flex-col items-start gap-0.5 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
                  data-testid="lint-issue-row"
                >
                  <span className="flex items-center gap-2 font-medium">
                    <span aria-hidden="true" className={'inline-block h-1.5 w-1.5 rounded-full ' + dot} />
                    <span className="text-gray-900 dark:text-gray-100">{ruleTitle}</span>
                    <span className="text-gray-500 dark:text-gray-400 text-xs font-normal">
                      {issue.cardName} · {describeLocation(issue)}
                    </span>
                  </span>
                  <span className="text-gray-700 dark:text-gray-300 text-xs">{message}</span>
                </button>
                {onFix && (
                  <div className="flex items-center gap-1 shrink-0 self-center">
                    {fixDisabled ? (
                      <span
                        data-testid="lint-fix-disabled"
                        className="px-2 py-0.5 text-xs text-gray-400 dark:text-gray-500 cursor-not-allowed"
                        title={t('harness.tools.lint.action.pluginReadOnly')}
                      >
                        {t('harness.tools.lint.action.fix')}
                      </span>
                    ) : (
                      <button
                        type="button"
                        data-testid="lint-fix-btn"
                        onClick={() => onFix(issue)}
                        className="px-2 py-0.5 text-xs rounded text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 font-medium"
                      >
                        {isPlugin && isSkillDomain
                          ? t('harness.tools.lint.action.overrideFix')
                          : t('harness.tools.lint.action.fix')}
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="lint-goto-btn"
                      onClick={() => onActivate(issue)}
                      className="px-2 py-0.5 text-xs rounded text-gray-600 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700"
                    >
                      {t('harness.tools.lint.action.goToFile')}
                    </button>
                  </div>
                )}
              </div>
              {isPathRule && pathNotice && (
                <div
                  data-testid="lint-issue-row-server-path-notice"
                  className="px-3 pb-2 -mt-1 flex flex-wrap items-start gap-2 text-[11px] text-amber-800 dark:text-amber-300"
                >
                  <span className="flex-1 min-w-0">{pathNotice}</span>
                  {onOpenRulePreferences && (
                    <button
                      type="button"
                      onClick={() => onOpenRulePreferences(issue.ruleId)}
                      data-testid="lint-issue-row-disable-cta"
                      className="shrink-0 px-2 py-0.5 rounded border border-amber-400 dark:border-amber-700 bg-white dark:bg-gray-900 text-amber-800 dark:text-amber-200 hover:bg-amber-50 dark:hover:bg-amber-900/40"
                    >
                      {t('harness.tools.lint.preferences.disableRule')}
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
