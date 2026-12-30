/**
 * ClosedFold - a category column's closed items, folded into one row under it (Story BS-56).
 *
 * The category view has no Close column, so what the status view would put there sits at the
 * bottom of its category: one "Closed N" row, folded at first, opened per column. No row when the
 * column has nothing closed.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import type { BoardItem } from '@hammoc/shared';
import { BoardCard, type CardActionCallbacks } from './BoardCard';

interface ClosedFoldProps {
  columnId: string;
  items: BoardItem[] | undefined;
  callbacks: CardActionCallbacks;
}

export function ClosedFold({ columnId, items, callbacks }: ClosedFoldProps) {
  const { t } = useTranslation('board');
  const [open, setOpen] = useState(false);
  if (!items || items.length === 0) return null;
  return (
    <div data-testid={`closed-fold-${columnId}`}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        data-testid={`closed-fold-toggle-${columnId}`}
        className="w-full flex items-center gap-1.5 px-2 py-1.5 rounded-md text-xs font-medium text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-surface-subtle transition-colors"
      >
        <ChevronRight className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-90' : ''}`} />
        {t('closedFold', { count: items.length })}
      </button>
      {open && (
        <div className="mt-1 space-y-2">
          {items.map((item) => (
            <BoardCard key={item.id} item={item} {...callbacks} />
          ))}
        </div>
      )}
    </div>
  );
}
