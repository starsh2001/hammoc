/**
 * ThinkingBlock - Collapsible display for Claude's thinking process
 * Story 7.4: Thinking Message Display - Task 1
 *
 * Features:
 * - Collapsed by default; toggling one block toggles ALL blocks globally
 * - Global state persists as the default for new blocks
 * - Expanded content with distinct styling (purple border + background)
 * - Markdown rendering via MarkdownRenderer
 * - Max height with scroll for long thinking content
 * - Full accessibility (aria-expanded, aria-controls, button element)
 */

import { memo, useId, useRef, useCallback, useEffect } from 'react';
import { Brain, ChevronRight, ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { MarkdownRenderer } from './MarkdownRenderer';
import { useChatStore } from '../stores/chatStore';
import { useScrollContext } from '../contexts/ScrollContext';
import { ProvisionalBadge } from './ProvisionalBadge';

interface ThinkingBlockProps {
  /** Thinking content (markdown string) */
  content: string;
  /** Whether thinking is still streaming */
  isStreaming?: boolean;
  /** Story 37.11/37.12: a CLI screen-scrape live estimate — shows a "preview" chip beside the header. */
  provisional?: boolean;
}

function ThinkingBlockImpl({ content, isStreaming = false, provisional = false }: ThinkingBlockProps) {
  const { t } = useTranslation('common');
  const isExpanded = useChatStore((s) => s.thinkingExpanded);
  const toggleThinkingExpanded = useChatStore((s) => s.toggleThinkingExpanded);
  const scrollCtx = useScrollContext();
  const contentId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  // Auto-scroll the inner content container to bottom during streaming
  useEffect(() => {
    if (isStreaming && isExpanded && contentRef.current) {
      contentRef.current.scrollTop = contentRef.current.scrollHeight;
    }
  }, [content, isStreaming, isExpanded]);

  const handleToggle = useCallback(() => {
    // Record the clicked button's viewport position before toggle
    const topBefore = buttonRef.current?.getBoundingClientRect().top ?? 0;
    toggleThinkingExpanded();
    // After re-render, adjust scroll so the clicked button stays in place.
    // Story 57.4: the toggle is global, so rows of the virtualized list change height
    // too and the list re-measures them in its ResizeObserver callbacks (shifting the
    // scroll for rows above the viewport). Correct AFTER that: an observer created now
    // is the newest, so its callback runs after the list's in the same frame. Two
    // frames without a callback (no layout engine, zero-size block) fall back.
    let done = false;
    const runOnce = () => {
      if (done) return;
      done = true;
      observer?.disconnect();
      correct();
    };
    const observer = typeof ResizeObserver !== 'undefined' && rootRef.current
      ? new ResizeObserver(runOnce)
      : null;
    if (observer && rootRef.current) observer.observe(rootRef.current);
    requestAnimationFrame(() => requestAnimationFrame(runOnce));
    function correct() {
      if (!buttonRef.current) return;
      const topAfter = buttonRef.current.getBoundingClientRect().top;
      const delta = topAfter - topBefore;
      if (delta !== 0) {
        // Use ScrollContext to adjust scroll as a scroll command,
        // preventing auto-scroll state corruption during position-preserving adjustments.
        if (scrollCtx) {
          scrollCtx.adjustScrollBy(delta);
        } else {
          // Fallback: find scroll parent directly (no guard)
          const scrollParent = buttonRef.current.closest('.overflow-y-auto');
          if (scrollParent instanceof HTMLElement) {
            scrollParent.scrollTop += delta;
          }
        }
      }
    }
  }, [toggleThinkingExpanded, scrollCtx]);

  return (
    <div
      ref={rootRef}
      className={
        isExpanded
          ? 'border-l-2 border-purple-300 dark:border-purple-700 bg-purple-50/50 dark:bg-purple-900/10 rounded-r pl-3 py-2'
          : ''
      }
    >
      <button
        ref={buttonRef}
        onClick={handleToggle}
        aria-expanded={isExpanded}
        aria-controls={contentId}
        className={`flex items-center gap-2 cursor-pointer rounded py-1 px-2
                   text-gray-500 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-surface-raised`}
      >
        <Brain className={`w-4 h-4 ${isExpanded ? 'text-purple-500' : ''}`} aria-hidden="true" />
        <span className={`text-xs ${isExpanded ? 'text-purple-600 dark:text-purple-400' : ''}`}>{isStreaming ? t('thinking.thinkingStreaming') : t('thinking.thinking')}</span>
        {provisional && <ProvisionalBadge />}
        {isExpanded
          ? <ChevronDown className="w-3 h-3" aria-hidden="true" />
          : <ChevronRight className="w-3 h-3" aria-hidden="true" />
        }
      </button>
      <div
        ref={contentRef}
        id={contentId}
        role={isExpanded ? 'region' : undefined}
        aria-label={isExpanded ? t('thinking.contentAria') : undefined}
        className={`overflow-hidden ${
          isExpanded ? 'max-h-96 overflow-y-auto mt-2' : 'max-h-0'
        }`}
      >
        {isExpanded && (
          <div className="text-sm text-gray-600 dark:text-gray-300">
            <MarkdownRenderer content={content} />
          </div>
        )}
      </div>
    </div>
  );
}

/** Story 57.4: memoized — a history row re-renders only when its own props change. */
export const ThinkingBlock = memo(ThinkingBlockImpl);
