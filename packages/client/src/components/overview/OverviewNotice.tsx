import type { ReactNode, Ref } from 'react';
import { AlertTriangle, ChevronRight } from 'lucide-react';

interface OverviewNoticeProps {
  title: string;
  count?: number;
  children: ReactNode;
  className?: string;
  testId?: string;
  role?: 'alert';
  /** For a page that jumps here: it opens the disclosure and scrolls to it. */
  detailsRef?: Ref<HTMLDetailsElement>;
}

/** Keep the status visible; native disclosure supports touch and keyboard equally. */
export function OverviewNotice({
  title, count, children, className = '', testId, role, detailsRef,
}: OverviewNoticeProps) {
  return (
    <div className={`min-w-0 max-w-full has-[details[open]]:basis-full has-[details[open]]:w-full ${className}`} data-testid={testId} role={role}>
      <details ref={detailsRef} className="group/notice min-w-0">
        <summary className="inline-flex min-h-8 items-center gap-2 py-1 list-none cursor-pointer text-xs text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white [&::-webkit-details-marker]:hidden focus-visible:outline-2 focus-visible:outline-blue-500 focus-visible:outline-offset-2">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
          <span className="min-w-0 break-words font-medium">{title}</span>
          {count !== undefined && (
            <span className="shrink-0 rounded-full bg-gray-200/60 dark:bg-surface-sunken px-2 text-xs tabular-nums text-gray-600 dark:text-gray-300">{count}</span>
          )}
          <ChevronRight className="h-4 w-4 shrink-0 text-gray-400 transition-transform group-open/notice:rotate-90" aria-hidden="true" />
        </summary>
        <div className="mt-2 px-4 py-3 border-l-2 border-amber-400 bg-gray-100 dark:bg-surface-subtle rounded-r-lg break-words space-y-2 text-xs text-gray-600 dark:text-gray-300">
          {children}
        </div>
      </details>
    </div>
  );
}
