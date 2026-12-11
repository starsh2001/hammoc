/**
 * RunnerSettingsSection — Settings › Script Runner (2026-10-09).
 *
 * The home for the runner's behavior trade-offs: subtle choices kept as
 * switches with a sensible default instead of being baked in (owner
 * direction). Each is a radio group whose first option is the default:
 *  - what a run a person starts from a runner's conversation becomes
 *    (`runnerUserSpawn`; absent = 'child'). Read at each spawn.
 * (Story 59.2 retired the reply-wait switch, `runnerUserReplyWait`: a
 * message sent into a run's conversation now stops that run after its step.)
 */
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { usePreferencesStore } from '../../stores/preferencesStore';

type UserSpawn = 'child' | 'separate';

const USER_SPAWN_OPTIONS: readonly UserSpawn[] = ['child', 'separate'];

interface ChoiceGroupProps<T extends string> {
  /** The preference key — the radio group's name. */
  name: 'runnerUserSpawn';
  /** i18n key base under `runner.`. */
  setting: 'userSpawn';
  testIdPrefix: string;
  options: readonly T[];
  value: T;
  onChoose: (value: T) => void;
}

function ChoiceGroup<T extends string>({ name, setting, testIdPrefix, options, value, onChoose }: ChoiceGroupProps<T>) {
  const { t } = useTranslation('settings');
  return (
    <fieldset>
      <legend className="text-sm font-medium text-gray-900 dark:text-white">
        {t(`runner.${setting}.title`)}
      </legend>
      <p className="mt-1 mb-3 text-xs text-gray-500 dark:text-gray-300">
        {t(`runner.${setting}.description`)}
      </p>
      <div className="space-y-2">
        {options.map((option) => (
          <label
            key={option}
            className={`
              relative flex items-start gap-3 p-3 rounded-lg border cursor-pointer transition-colors
              ${value === option
                ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20'
                : 'border-gray-300 dark:border-surface-line-strong hover:bg-gray-50 dark:hover:bg-surface-raised'
              }
            `}
          >
            <input
              type="radio"
              name={name}
              value={option}
              checked={value === option}
              onChange={() => onChoose(option)}
              className="sr-only"
              aria-describedby={`${testIdPrefix}-desc-${option}`}
              data-testid={`${testIdPrefix}-${option}`}
            />
            <div className={`w-4 h-4 mt-0.5 rounded-full border-2 flex-shrink-0 flex items-center justify-center ${
              value === option
                ? 'border-blue-500'
                : 'border-gray-400 dark:border-gray-500'
            }`}>
              {value === option && (
                <div className="w-2 h-2 rounded-full bg-blue-500" />
              )}
            </div>
            <div>
              <span className={`text-sm font-medium ${value === option ? 'text-blue-700 dark:text-blue-300' : 'text-gray-900 dark:text-white'}`}>
                {t(`runner.${setting}.${option}.label`)}
              </span>
              <p
                id={`${testIdPrefix}-desc-${option}`}
                className="text-xs text-gray-500 dark:text-gray-300 mt-0.5"
              >
                {t(`runner.${setting}.${option}.description`)}
              </p>
            </div>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function RunnerSettingsSection() {
  const { t } = useTranslation('settings');
  const preferences = usePreferencesStore((s) => s.preferences);
  const updatePreference = usePreferencesStore((s) => s.updatePreference);
  const userSpawn: UserSpawn = preferences.runnerUserSpawn === 'separate' ? 'separate' : 'child';

  const saved = () => toast.success(t('toast.settingSaved'));

  return (
    <div className="space-y-6">
      <ChoiceGroup
        name="runnerUserSpawn"
        setting="userSpawn"
        testIdPrefix="runner-user-spawn"
        options={USER_SPAWN_OPTIONS}
        value={userSpawn}
        onChoose={(value) => {
          if (value === userSpawn) return;
          updatePreference('runnerUserSpawn', value);
          saved();
        }}
      />
    </div>
  );
}
