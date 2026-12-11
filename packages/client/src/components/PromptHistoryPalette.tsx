/**
 * PromptHistoryPalette - Prompt history list overlay for touch devices
 *
 * Touch counterpart of the ArrowUp/Down history navigation in ChatInput:
 * mobile keyboards have no arrow keys, so an upward swipe on the empty
 * input opens this palette instead. Mirrors the visual language of the
 * command/snippet palettes (overlay anchored above the input, tap to fill).
 *
 * Items are received oldest → newest and rendered in that order, so the
 * most recent prompt sits closest to the input; the list starts scrolled
 * to the bottom.
 */

import { useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { History, X } from 'lucide-react';

interface PromptHistoryPaletteProps {
  /** History entries, oldest → newest */
  items: string[];
  /** Callback when an entry is tapped (fills the input, does not send) */
  onSelect: (text: string) => void;
  /** Callback when the close (✕) button is tapped */
  onClose: () => void;
}

export function PromptHistoryPalette({ items, onSelect, onClose }: PromptHistoryPaletteProps) {
  const { t } = useTranslation('chat');
  const listRef = useRef<HTMLUListElement>(null);

  // Start scrolled to the bottom — the newest entry is the most likely pick.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  return (
    <div
      data-testid="prompt-history-palette"
      className="absolute bottom-full left-0 right-0 mb-1 bg-white dark:bg-surface-raised
                 border border-gray-300 dark:border-surface-line rounded-lg shadow-lg
                 z-50 py-1"
    >
      <div className="px-3 py-1.5 flex items-center gap-1.5 text-xs font-semibold text-gray-500 dark:text-gray-300 uppercase tracking-wider">
        <History size={12} aria-hidden="true" />
        {t('history.title')}
        <button
          type="button"
          onClick={onClose}
          aria-label={t('history.closeAria')}
          className="ml-auto -my-1 p-2 rounded hover:bg-gray-200 dark:hover:bg-surface-line
                     text-gray-400 dark:text-gray-400 hover:text-gray-600 dark:hover:text-gray-200
                     transition-colors"
        >
          <X size={14} />
        </button>
      </div>
      {items.length === 0 ? (
        <p className="text-center text-gray-500 dark:text-gray-300 text-sm py-4">
          {t('history.empty')}
        </p>
      ) : (
        <ul
          ref={listRef}
          role="listbox"
          id="prompt-history-palette"
          aria-label={t('history.listAria')}
          className="max-h-[280px] overflow-y-auto overscroll-contain"
        >
          {items.map((text, index) => (
            <li
              key={`${index}-${text.slice(0, 32)}`}
              role="option"
              aria-selected={false}
              onClick={() => onSelect(text)}
              className="cursor-pointer px-3 py-2.5 text-sm
                         text-gray-900 dark:text-gray-100
                         hover:bg-gray-100 dark:hover:bg-surface-subtle
                         active:bg-blue-100 dark:active:bg-blue-900/40
                         border-t border-gray-100 dark:border-surface-hover first:border-t-0"
            >
              <span className="line-clamp-2 break-words whitespace-pre-line">{text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
