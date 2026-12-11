/**
 * LayoutToggleButton - Toggle between narrow (1280px) and wide (full-width) layout
 */

import { Maximize2, Minimize2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useLayoutMode } from '../hooks/useLayoutMode';

/**
 * Colour pair for the header the button sits on. The pairing belongs to the
 * caller: most headers are the always-dark chrome (`bg-surface-header`), but
 * the settings page header is light in light themes, where white glyphs vanish.
 * Two whole class sets (not an override appended to one) so Tailwind's
 * generation order never decides which colour wins.
 */
const SURFACE_CLASSES = {
  dark: 'hover:bg-white/10 dark:hover:bg-surface-subtle text-white/80 dark:text-gray-300',
  light: 'hover:bg-gray-100 dark:hover:bg-surface-subtle text-gray-700 dark:text-gray-200',
} as const;

interface LayoutToggleButtonProps {
  className?: string;
  /** Background of the header hosting the button (default: the dark chrome). */
  surface?: keyof typeof SURFACE_CLASSES;
}

export function LayoutToggleButton({ className = '', surface = 'dark' }: LayoutToggleButtonProps) {
  const { layoutMode, toggleLayoutMode } = useLayoutMode();
  const { t } = useTranslation('settings');
  const isWide = layoutMode === 'wide';

  return (
    <button
      onClick={toggleLayoutMode}
      className={`p-2 rounded-lg ${SURFACE_CLASSES[surface]} transition-colors
                 focus:outline-none focus:ring-2 focus:ring-blue-500 ${className}`}
      aria-label={isWide ? t('layout.narrowAria') : t('layout.wideAria')}
      title={isWide ? t('layout.narrowTitle') : t('layout.wideTitle')}
    >
      {isWide ? (
        <Minimize2 className="w-5 h-5" aria-hidden="true" />
      ) : (
        <Maximize2 className="w-5 h-5" aria-hidden="true" />
      )}
    </button>
  );
}
