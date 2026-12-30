/**
 * EmptyState - Reusable empty state component
 * [Source: Story 3.4 - Task 4]
 */

import { MessageSquare, Plus } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { EmptyStateIcon } from './EmptyStateIcon';

interface EmptyStateProps {
  /** Icon to display (default: MessageSquare) */
  icon?: LucideIcon;
  /** Title text */
  title: string;
  /** Description text */
  description: string;
  /** Action button text (hidden if not provided) */
  actionLabel?: string;
  /** Action button click handler */
  onAction?: () => void;
}

export function EmptyState({
  icon: Icon = MessageSquare,
  title,
  description,
  actionLabel,
  onAction,
}: EmptyStateProps) {
  return (
    // Same block as the terminal tab's empty state: centred in the space its parent gives it
    // (flex-1 in a flex column), same icon spacing, text and button sizes.
    <div className="flex flex-1 flex-col items-center justify-center p-8 text-center" role="status" aria-label={title}>
      <EmptyStateIcon icon={Icon} className="mb-4" />
      <p className="text-sm font-medium text-gray-700 dark:text-gray-200 mb-1">
        {title}
      </p>
      <p className="text-xs text-gray-500 dark:text-gray-300 mb-4">
        {description}
      </p>
      {actionLabel && onAction && (
        <button
          onClick={onAction}
          className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600 rounded-lg transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 dark:focus:ring-offset-surface-page"
        >
          <Plus className="w-4 h-4" aria-hidden="true" />
          {actionLabel}
        </button>
      )}
    </div>
  );
}
