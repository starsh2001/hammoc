/**
 * IssueEditDialog - Modal dialog for editing existing issues
 * [Source: Story 21.3 - Task 3]
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { useOverlayEscape } from '../../hooks/useOverlayEscape';
import { useTranslation } from 'react-i18next';
import { X, Loader2, ImagePlus, Trash2 } from 'lucide-react';
import type { BoardItem, UpdateIssueRequest, IssueAttachment } from '@hammoc/shared';
import { boardApi } from '../../services/api/board.js';
import { useFileStore } from '../../stores/fileStore';
import type { IssueLinkStatus } from '../../utils/grovespecIssueLink';

const ACCEPTED_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const ACCEPT_STRING = ACCEPTED_TYPES.join(',');
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const MAX_FILES = 10;

interface IssueEditDialogProps {
  open: boolean;
  issue: BoardItem | null;
  projectSlug?: string;
  /** Linked GroveSpec node state (Story BS-42); undefined when the issue has no links. */
  linkStatus?: IssueLinkStatus;
  onClose: () => void;
  /** Saves the fields, then uploads `files` (the added attachments) and refreshes the board. */
  onSubmit: (issueId: string, data: UpdateIssueRequest, files: File[]) => Promise<void>;
  /** An existing attachment was deleted on the server — the board's copy of the issue is stale. */
  onAttachmentsChange?: () => void;
}

export function IssueEditDialog({ open, issue, ...formProps }: IssueEditDialogProps) {
  if (!open || !issue) return null;
  // The form mounts only while open and is keyed by the issue, so its fields start
  // from this issue in the very first committed frame and opening another issue
  // never shows the last one's values (RU-09.2.2 v2 verify4 new-A).
  return <IssueEditForm key={issue.id} issue={issue} {...formProps} />;
}

type IssueEditFormProps = Omit<IssueEditDialogProps, 'open' | 'issue'> & { issue: BoardItem };

function IssueEditForm({ issue, projectSlug, linkStatus, onClose, onSubmit, onAttachmentsChange }: IssueEditFormProps) {
  const { t } = useTranslation('board');
  const [title, setTitle] = useState(issue.title);
  const [description, setDescription] = useState(issue.description || '');
  const [severity, setSeverity] = useState(issue.severity || '');
  const [issueType, setIssueType] = useState(issue.issueType || '');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [existingAttachments, setExistingAttachments] = useState<IssueAttachment[]>(issue.attachments || []);
  const [pendingFiles, setPendingFiles] = useState<{ file: File; previewUrl: string }[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Preview blobs live until the dialog lets go of them — including when it
  // unmounts with files still pending (closing, or leaving the board, without saving).
  const pendingFilesRef = useRef(pendingFiles);
  pendingFilesRef.current = pendingFiles;
  useEffect(() => () => {
    pendingFilesRef.current.forEach((pf) => URL.revokeObjectURL(pf.previewUrl));
  }, []);

  // Closing unmounts the form; the unmount cleanup above releases pending previews.
  const handleClose = useCallback(() => {
    if (!isSubmitting) onClose();
  }, [isSubmitting, onClose]);

  // Escape key to close (the form is mounted only while the dialog is open)
  useOverlayEscape(true, handleClose);

  const totalAttachments = existingAttachments.length + pendingFiles.length;

  const addFiles = useCallback((files: FileList | File[]) => {
    setFileError(null);
    const newFiles: { file: File; previewUrl: string }[] = [];

    for (const file of Array.from(files)) {
      if (totalAttachments + newFiles.length >= MAX_FILES) {
        setFileError(t('issue.maxAttachments'));
        break;
      }
      if (!ACCEPTED_TYPES.includes(file.type)) {
        setFileError(t('issue.invalidFileType'));
        continue;
      }
      if (file.size > MAX_FILE_SIZE) {
        setFileError(t('issue.fileTooLarge'));
        continue;
      }
      newFiles.push({ file, previewUrl: URL.createObjectURL(file) });
    }

    if (newFiles.length > 0) {
      setPendingFiles((prev) => [...prev, ...newFiles]);
    }
  }, [totalAttachments, t]);

  const removePendingFile = useCallback((index: number) => {
    setPendingFiles((prev) => {
      const removed = prev[index];
      if (removed) URL.revokeObjectURL(removed.previewUrl);
      return prev.filter((_, i) => i !== index);
    });
    setFileError(null);
  }, []);

  const removeExistingAttachment = useCallback(async (attachment: IssueAttachment) => {
    if (!projectSlug) return;
    setFileError(null);
    try {
      await boardApi.deleteAttachment(projectSlug, issue.id, attachment.filename);
    } catch {
      // The attachment stays listed — the person can retry.
      setFileError(t('issue.attachmentDeleteFailed'));
      return;
    }
    setExistingAttachments((prev) => prev.filter((a) => a.filename !== attachment.filename));
    onAttachmentsChange?.();
  }, [projectSlug, issue, t, onAttachmentsChange]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    if (e.dataTransfer.files.length > 0) {
      addFiles(e.dataTransfer.files);
    }
  }, [addFiles]);

  const isTitleValid = title.trim().length > 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isTitleValid || isSubmitting) return;

    // Only the fields the person changed: the form was filled from the board's copy,
    // which may predate another device's or an AI's edit — resending an untouched field
    // would write that stale value over theirs (SR-D v2 #3). The server rewrites only
    // the fields a request names.
    const data: UpdateIssueRequest = {};
    if (title !== issue.title) data.title = title.trim();
    if (description !== (issue.description || '')) data.description = description.trim();
    // '' clears the field ("Not selected"); leaving it out keeps the stored value.
    if (severity !== (issue.severity || '')) data.severity = severity as UpdateIssueRequest['severity'];
    if (issueType !== (issue.issueType || '')) data.issueType = issueType as UpdateIssueRequest['issueType'];

    setIsSubmitting(true);
    try {
      await onSubmit(issue.id, data, projectSlug ? pendingFiles.map((pf) => pf.file) : []);
      pendingFiles.forEach((pf) => URL.revokeObjectURL(pf.previewUrl));
      setPendingFiles([]);
    } catch {
      // Error is handled by the parent component
    } finally {
      setIsSubmitting(false);
    }
  };
  const isUploading = isSubmitting && pendingFiles.length > 0;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t('issue.edit')}
    >
      {/* Overlay */}
      <div
        className="absolute inset-0 bg-black/50"
        onClick={handleClose}
        aria-hidden="true"
      />

      {/* Dialog */}
      <div className="relative w-full max-w-md bg-white dark:bg-surface-raised rounded-lg shadow-xl max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-300 dark:border-surface-line flex-shrink-0">
          <h2 className="text-base font-semibold text-gray-900 dark:text-white">
            {t('issue.edit')}
          </h2>
          <button
            onClick={handleClose}
            className="p-1 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 rounded transition-colors"
            aria-label={t('common:button.close')}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="p-4 space-y-4 overflow-y-auto">
          {/* Title */}
          <div>
            <label
              htmlFor="edit-issue-title"
              className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-1"
            >
              {t('issue.title')}
            </label>
            <input
              id="edit-issue-title"
              type="text"
              required
              autoFocus
              maxLength={200}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('issue.titlePlaceholder')}
              className="w-full px-3 py-2 border border-gray-300 dark:border-surface-line-strong rounded-lg bg-white dark:bg-surface-subtle text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-gray-500 focus:ring-2 focus:ring-blue-500 focus:border-transparent text-sm"
            />
          </div>

          {/* Description */}
          <div>
            <label
              htmlFor="edit-issue-description"
              className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-1"
            >
              {t('issue.description')}
            </label>
            <textarea
              id="edit-issue-description"
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('issue.descriptionPlaceholder')}
              className="w-full px-3 py-2 border border-gray-300 dark:border-surface-line-strong rounded-lg bg-white dark:bg-surface-subtle text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-gray-500 focus:ring-2 focus:ring-blue-500 focus:border-transparent text-sm resize-none"
            />
          </div>

          {/* Severity & Type row */}
          <div className="flex gap-3">
            <div className="flex-1">
              <label
                htmlFor="edit-issue-severity"
                className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-1"
              >
                {t('issue.severity')}
              </label>
              <select
                id="edit-issue-severity"
                value={severity}
                onChange={(e) => setSeverity(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 dark:border-surface-line-strong rounded-lg bg-white dark:bg-surface-subtle text-gray-900 dark:text-white text-sm focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              >
                <option value="">{t('common:notSelected')}</option>
                <option value="low">{t('issue.severityLow')}</option>
                <option value="medium">{t('issue.severityMedium')}</option>
                <option value="high">{t('issue.severityHigh')}</option>
                <option value="critical">{t('issue.severityCritical')}</option>
              </select>
            </div>

            <div className="flex-1">
              <label
                htmlFor="edit-issue-type"
                className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-1"
              >
                {t('issue.type')}
              </label>
              <select
                id="edit-issue-type"
                value={issueType}
                onChange={(e) => setIssueType(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 dark:border-surface-line-strong rounded-lg bg-white dark:bg-surface-subtle text-gray-900 dark:text-white text-sm focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              >
                <option value="">{t('common:notSelected')}</option>
                <option value="bug">{t('issue.typeBug')}</option>
                <option value="improvement">{t('issue.typeImprovement')}</option>
              </select>
            </div>
          </div>

          {/* Linked GroveSpec nodes (read-only — links are written by the agent) */}
          {linkStatus && (
            <div data-testid="grovespec-link-list">
              <p className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-1">
                {t('issue.grovespecLinks.title')}
              </p>
              <ul className="space-y-1">
                {linkStatus.nodes.map((node) => {
                  const filePath = node.kind === 'present' ? node.filePath : undefined;
                  const body = (
                    <>
                      {/* The id cell shrinks and wraps a run too long for the row: a "not in tree" line is
                          often a hand-written sentence and must stay fully readable inside the row. */}
                      <span data-testid="grovespec-link-id" className="font-mono text-xs text-gray-700 dark:text-gray-200 min-w-0 [overflow-wrap:anywhere]">{node.id}</span>
                      {node.kind === 'present' && (
                        <>
                          <span className="text-xs text-gray-600 dark:text-gray-300 truncate min-w-0 flex-1">{node.name}</span>
                          {node.status && (
                            <span className="text-xs px-1.5 py-0.5 rounded bg-gray-100 text-gray-700 dark:bg-surface-subtle dark:text-gray-200 flex-shrink-0">
                              {node.status}
                            </span>
                          )}
                          {node.recheckOpen && (
                            <span className="text-xs px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300 flex-shrink-0">
                              {t('issue.grovespecLinks.recheck')}
                            </span>
                          )}
                        </>
                      )}
                      {node.kind === 'missing' && (
                        <span className="text-xs px-1.5 py-0.5 rounded bg-red-50 text-red-700 dark:bg-red-900/20 dark:text-red-300 flex-shrink-0">
                          {t('issue.grovespecLinks.missing')}
                        </span>
                      )}
                    </>
                  );
                  const rowClass = 'w-full flex items-center gap-2 px-2 py-1.5 rounded border border-gray-200 dark:border-surface-line text-left';
                  return (
                    <li key={node.id}>
                      {filePath && projectSlug ? (
                        <button
                          type="button"
                          onClick={() => useFileStore.getState().openFileInEditor(projectSlug, filePath)}
                          className={`${rowClass} hover:border-blue-400 dark:hover:border-blue-500 transition-colors`}
                        >
                          {body}
                        </button>
                      ) : (
                        <div className={rowClass}>{body}</div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {/* Attachments */}
          {projectSlug && (
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-200 mb-1">
                {t('issue.attachments')}
              </label>

              {/* Existing attachments */}
              {existingAttachments.length > 0 && (
                <div className="flex flex-wrap gap-2 mb-2">
                  {existingAttachments.map((att) => (
                    <div key={att.filename} className="relative group">
                      <img
                        src={boardApi.getAttachmentUrl(projectSlug, issue.id, att.filename)}
                        alt={att.originalName}
                        className="w-16 h-16 object-cover rounded-lg border border-gray-300 dark:border-surface-line-strong"
                      />
                      <button
                        type="button"
                        onClick={() => removeExistingAttachment(att)}
                        className="absolute -top-1.5 -right-1.5 w-5 h-5 bg-red-500 text-white rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                        aria-label={t('issue.removeAttachment')}
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                      <p className="text-[10px] text-gray-400 truncate w-16 text-center mt-0.5">{att.originalName}</p>
                    </div>
                  ))}
                </div>
              )}

              {/* Pending files preview */}
              {pendingFiles.length > 0 && (
                <div className="flex flex-wrap gap-2 mb-2">
                  {pendingFiles.map((pf, index) => (
                    <div key={index} className="relative group">
                      <img
                        src={pf.previewUrl}
                        alt={pf.file.name}
                        className="w-16 h-16 object-cover rounded-lg border-2 border-dashed border-blue-300 dark:border-blue-600"
                      />
                      <button
                        type="button"
                        onClick={() => removePendingFile(index)}
                        className="absolute -top-1.5 -right-1.5 w-5 h-5 bg-red-500 text-white rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                        aria-label={t('issue.removeAttachment')}
                      >
                        <X className="w-3 h-3" />
                      </button>
                      <p className="text-[10px] text-blue-400 truncate w-16 text-center mt-0.5">{pf.file.name}</p>
                    </div>
                  ))}
                </div>
              )}

              {/* Add more button / drop zone */}
              {totalAttachments < MAX_FILES && (
                <div
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={handleDrop}
                  onClick={() => fileInputRef.current?.click()}
                  className="border-2 border-dashed border-gray-300 dark:border-surface-line-strong rounded-lg p-2 text-center cursor-pointer hover:border-blue-400 dark:hover:border-blue-500 transition-colors"
                >
                  <ImagePlus className="w-4 h-4 mx-auto text-gray-500 dark:text-gray-400 mb-0.5" />
                  <p className="text-xs text-gray-500 dark:text-gray-300">{t('issue.addAttachment')}</p>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept={ACCEPT_STRING}
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files) addFiles(e.target.files);
                      e.target.value = '';
                    }}
                  />
                </div>
              )}

              {fileError && (
                <p className="mt-1 text-xs text-red-500">{fileError}</p>
              )}
            </div>
          )}

          {/* Actions */}
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={handleClose}
              disabled={isSubmitting || isUploading}
              className="px-4 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-surface-subtle rounded-lg transition-colors disabled:opacity-50"
            >
              {t('common:button.cancel')}
            </button>
            <button
              type="submit"
              disabled={!isTitleValid || isSubmitting || isUploading}
              className="px-4 py-2 text-sm bg-blue-500 hover:bg-blue-600 text-white rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5"
            >
              {(isSubmitting || isUploading) && <Loader2 className="w-4 h-4 animate-spin" />}
              <span>{isUploading ? t('issue.uploading') : t('common:button.save')}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
