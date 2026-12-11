/**
 * RU-11.1.2 #25: the delete confirmation the hook and MCP editors open over themselves
 * (Story 28.3 AC1(d) — create / edit / delete / toggle). Escape cancels this, not the editor.
 */

import { useOverlayEscape } from '../../../hooks/useOverlayEscape';

interface Props {
  message: string;
  submitLabel: string;
  cancelLabel: string;
  onCancel(): void;
  onConfirm(): void;
}

export function EditorDeleteConfirm({ message, submitLabel, cancelLabel, onCancel, onConfirm }: Props) {
  useOverlayEscape(true, onCancel);
  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40"
      onClick={onCancel}
    >
      <div
        role="alertdialog"
        data-testid="editor-delete-confirm"
        aria-modal="true"
        className="bg-white dark:bg-surface-raised rounded-xl shadow-xl max-w-md w-full min-w-0 mx-4 ring-1 ring-gray-200 dark:ring-gray-700 p-4"
        onClick={(e) => e.stopPropagation()}
      >
        <p className="text-sm text-gray-800 dark:text-gray-100 mb-4 break-words">{message}</p>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 text-sm rounded-md text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            data-testid="editor-delete-confirm-submit"
            onClick={onConfirm}
            className="px-3 py-1.5 text-sm rounded-md bg-red-600 hover:bg-red-700 text-white"
          >
            {submitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
