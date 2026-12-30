/**
 * KanbanColumn - Single kanban column with header and card list
 * [Source: Story 21.2 - Task 7, Story 21.3 - Task 6]
 */

import { useRef, useCallback } from 'react';
import { DragDropContext, Droppable, Draggable, type DropResult } from '@hello-pangea/dnd';
import type { BoardItem, BoardColumnConfig } from '@hammoc/shared';
import { BoardCard } from './BoardCard';
import type { CardActionCallbacks } from './BoardCard';
import { ClosedFold } from './ClosedFold';

interface KanbanColumnProps extends CardActionCallbacks {
  columnConfig: BoardColumnConfig;
  items: BoardItem[];
  style?: React.CSSProperties;
  /**
   * When provided, cards become draggable and drops within this column call
   * back with (columnId, fromIndex, toIndex). Cross-column dragging is not a
   * sort concern (status changes live in the card menu), so each column is its
   * own DragDropContext — drops outside it are cancelled by the library.
   */
  onReorder?: (columnId: string, fromIndex: number, toIndex: number) => void;
  /** Category view: this column's closed items, folded under its cards (Story BS-56). */
  closedItems?: BoardItem[];
}

export function KanbanColumn({
  columnConfig,
  items,
  style,
  onReorder,
  closedItems,
  onQuickFix,
  onPromote,
  onEdit,
  onClose,
  onReopen,
  onDelete,
  onWorkflowAction,
  onValidateAndFixAction,
  onValidateOnlyAction,
  onViewEpicStories,
  onCreateNextStory,
  onRequestQAReview,
  onIssueStatusChange,
  onCommitAndComplete,
  onGrovespecIssue,
  getGrovespecLinks,
  onOpenWeavedocLedger,
  onCardClick,
}: KanbanColumnProps) {
  const listRef = useRef<HTMLDivElement | null>(null);

  // Stop wheel propagation so the board's non-passive handler never fires on scrollable columns
  const handleWheel = useCallback((e: WheelEvent) => {
    const el = listRef.current;
    if (!el) return;
    if (el.scrollHeight > el.clientHeight) {
      e.stopPropagation();
    }
  }, []);

  // Callback ref (not a mount-once effect): toggling the sort mode swaps the
  // list between the draggable and plain branches, replacing the DOM node —
  // the listener must follow the element, or the replacement scrolls the
  // whole board horizontally instead of the column vertically.
  const setListEl = useCallback(
    (el: HTMLDivElement | null) => {
      listRef.current?.removeEventListener('wheel', handleWheel);
      listRef.current = el;
      el?.addEventListener('wheel', handleWheel, { passive: true });
    },
    [handleWheel],
  );

  const handleDragEnd = useCallback(
    (result: DropResult) => {
      if (!onReorder || !result.destination) return;
      if (result.destination.index === result.source.index) return;
      onReorder(columnConfig.id, result.source.index, result.destination.index);
    },
    [onReorder, columnConfig.id],
  );

  const cardCallbacks = {
    onQuickFix,
    onPromote,
    onEdit,
    onClose,
    onReopen,
    onDelete,
    onWorkflowAction,
    onValidateAndFixAction,
    onValidateOnlyAction,
    onViewEpicStories,
    onCreateNextStory,
    onRequestQAReview,
    onIssueStatusChange,
    onCommitAndComplete,
    onGrovespecIssue,
    getGrovespecLinks,
    onOpenWeavedocLedger,
    onCardClick,
  };

  const listClassName =
    'flex-1 overflow-y-auto overflow-x-hidden px-2 pb-2 space-y-2 overscroll-contain';

  return (
    <div
      className={`flex flex-col h-full min-h-0 bg-gray-50 dark:bg-surface-page rounded-lg border-t-2 ${columnConfig.colorClass}`}
      style={style}
    >
      {/* Column header */}
      <div className="px-3 py-2 flex items-center justify-between">
        <span className="text-sm font-semibold text-gray-700 dark:text-gray-200">
          {columnConfig.label}
        </span>
        <span className="text-xs font-medium text-gray-500 dark:text-gray-400 bg-gray-200 dark:bg-surface-subtle px-1.5 py-0.5 rounded-full" data-testid={`column-count-${columnConfig.id}`}>
          {items.length}
        </span>
      </div>

      {/* Card list */}
      {onReorder ? (
        <DragDropContext onDragEnd={handleDragEnd}>
          <Droppable droppableId={columnConfig.id}>
            {(provided) => (
              <div
                ref={(el) => {
                  setListEl(el);
                  provided.innerRef(el);
                }}
                {...provided.droppableProps}
                className={listClassName}
              >
                {items.map((item, index) => (
                  <Draggable key={item.id} draggableId={item.id} index={index}>
                    {(dragProvided, snapshot) => (
                      <div
                        ref={dragProvided.innerRef}
                        {...dragProvided.draggableProps}
                        {...dragProvided.dragHandleProps}
                        className={snapshot.isDragging ? 'opacity-90' : undefined}
                      >
                        <BoardCard item={item} {...cardCallbacks} />
                      </div>
                    )}
                  </Draggable>
                ))}
                {provided.placeholder}
                <ClosedFold columnId={columnConfig.id} items={closedItems} callbacks={cardCallbacks} />
              </div>
            )}
          </Droppable>
        </DragDropContext>
      ) : (
        <div ref={setListEl} className={listClassName}>
          {items.map((item) => (
            <BoardCard key={item.id} item={item} {...cardCallbacks} />
          ))}
          <ClosedFold columnId={columnConfig.id} items={closedItems} callbacks={cardCallbacks} />
        </div>
      )}
    </div>
  );
}
