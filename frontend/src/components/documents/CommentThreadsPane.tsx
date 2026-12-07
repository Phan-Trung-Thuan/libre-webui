/*
 * Libre WebUI
 * Copyright (C) 2025 Kroonen AI, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at:
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Loader2,
  MoreVertical,
  RotateCcw,
  Send,
  Sparkles,
} from 'lucide-react';
import type {
  DocumentAccessSummary,
  DocumentAnchor,
  DocumentCommentThreadView,
  DocumentEditDiffView,
  DocumentEditIntent,
  DocumentPreviewFormat,
} from '@/types/documentReview';
import { useAuthStore } from '@/store/authStore';
import { useAppStore } from '@/store/appStore';
import { documentReviewApi } from '@/utils/api';
import { cn } from '@/utils';

const RevisionImagePair: React.FC<{
  fileId: string;
  beforeRevisionId: string;
  afterRevisionId: string;
}> = ({ fileId, beforeRevisionId, afterRevisionId }) => {
  const { t } = useTranslation();
  const [urls, setUrls] = useState<{ before?: string; after?: string }>({});

  useEffect(() => {
    let cancelled = false;
    let beforeUrl: string | undefined;
    let afterUrl: string | undefined;

    const load = async () => {
      try {
        const [bBlob, aBlob] = await Promise.all([
          documentReviewApi.fetchRevisionBlob(fileId, beforeRevisionId, false),
          documentReviewApi.fetchRevisionBlob(fileId, afterRevisionId, false),
        ]);
        if (cancelled) return;
        beforeUrl = URL.createObjectURL(bBlob);
        afterUrl = URL.createObjectURL(aBlob);
        setUrls({ before: beforeUrl, after: afterUrl });
      } catch {
        // Ignore preview pair errors
      }
    };

    void load();
    return () => {
      cancelled = true;
      if (beforeUrl) URL.revokeObjectURL(beforeUrl);
      if (afterUrl) URL.revokeObjectURL(afterUrl);
    };
  }, [fileId, beforeRevisionId, afterRevisionId]);

  if (!urls.before || !urls.after) return null;

  return (
    <div className='mt-2 grid grid-cols-2 gap-1.5'>
      <div className='rounded-lg border border-line bg-canvas p-1'>
        <div className='mb-0.5 text-[10px] text-ink-subtle'>
          {t('documentReview.diff.before', { defaultValue: 'Before' })}
        </div>
        <img
          src={urls.before}
          alt='Before'
          className='max-h-24 w-full rounded object-contain'
        />
      </div>
      <div className='rounded-lg border border-line bg-canvas p-1'>
        <div className='mb-0.5 text-[10px] text-emerald-600 dark:text-emerald-400'>
          {t('documentReview.diff.after', { defaultValue: 'After' })}
        </div>
        <img
          src={urls.after}
          alt='After'
          className='max-h-24 w-full rounded object-contain'
        />
      </div>
    </div>
  );
};

const CompactDiffDetails: React.FC<{
  fileId: string;
  diff: DocumentEditDiffView;
  canRestore: boolean;
  onRestoreRevision?: (revisionId: string) => Promise<void>;
}> = ({ fileId, diff, canRestore, onRestoreRevision }) => {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);

  return (
    <div className='mt-1.5'>
      <div className='flex flex-wrap items-center gap-2 text-[11px]'>
        <button
          type='button'
          onClick={() => setExpanded(v => !v)}
          className='inline-flex items-center gap-1 rounded-md bg-surface-subtle px-2 py-0.5 font-medium text-ink-muted hover:text-ink'
        >
          {expanded ? (
            <ChevronUp className='h-3 w-3' />
          ) : (
            <ChevronDown className='h-3 w-3' />
          )}
          {expanded
            ? t('documentReview.drive.hideDiff', {
                defaultValue: 'Hide changes',
              })
            : t('documentReview.drive.viewDiff', {
                defaultValue: 'View changes',
              })}
        </button>

        {canRestore && diff.beforeRevisionId && onRestoreRevision && (
          <button
            type='button'
            onClick={() => void onRestoreRevision(diff.beforeRevisionId!)}
            className='inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-primary-600 hover:bg-primary-500/10 dark:text-primary-400'
          >
            <RotateCcw className='h-3 w-3' />
            {t('documentReview.drive.undo', { defaultValue: 'Undo' })}
          </button>
        )}
      </div>

      {diff.layoutCheck && (
        <div
          data-testid='pdf-layout-check-badge'
          className={cn(
            'mt-1.5 rounded-lg border px-2 py-1 text-[10px]',
            diff.layoutCheck.overflowDetected
              ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300'
              : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
          )}
        >
          {diff.layoutCheck.details[0] ??
            (diff.layoutCheck.overflowDetected
              ? t('documentReview.pdf.layoutWarning', {
                  defaultValue: 'PDF layout overflow warning',
                })
              : t('documentReview.pdf.layoutOk', {
                  defaultValue: 'PDF layout check passed',
                }))}
        </div>
      )}

      {expanded && (
        <div className='mt-1.5 rounded-lg border border-line bg-canvas p-2 text-[10px]'>
          {diff.cellChanges && diff.cellChanges.length > 0 && (
            <table className='w-full border-collapse font-mono'>
              <thead>
                <tr className='border-b border-line text-ink-muted'>
                  <th className='px-1 py-0.5 text-start'>Cell</th>
                  <th className='px-1 py-0.5 text-start'>Before</th>
                  <th className='px-1 py-0.5 text-start'>After</th>
                </tr>
              </thead>
              <tbody>
                {diff.cellChanges.map(ch => (
                  <tr
                    key={`${ch.sheetName}:${ch.ref}`}
                    className='border-b border-line/50 last:border-b-0'
                  >
                    <td className='px-1 py-0.5 font-semibold'>{ch.ref}</td>
                    <td className='px-1 py-0.5 text-red-700 dark:text-red-300'>
                      {ch.beforeFormula || ch.beforeValue || '—'}
                    </td>
                    <td className='px-1 py-0.5 text-emerald-700 dark:text-emerald-300'>
                      {ch.afterFormula
                        ? `${ch.afterFormula} (${ch.afterValue})`
                        : ch.afterValue}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {diff.hunks && diff.hunks.length > 0 && (
            <div className='max-h-32 overflow-y-auto font-mono'>
              {diff.hunks.slice(0, 30).map((h, idx) => (
                <div
                  key={idx}
                  className={cn(
                    'whitespace-pre-wrap px-1 py-0.5',
                    h.type === 'remove'
                      ? 'bg-red-500/12 text-red-700 dark:text-red-300'
                      : h.type === 'add'
                        ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                        : 'text-ink-muted'
                  )}
                >
                  {h.type === 'remove' ? '- ' : h.type === 'add' ? '+ ' : '  '}
                  {h.line}
                </div>
              ))}
            </div>
          )}

          {diff.kind === 'image' &&
            diff.beforeRevisionId &&
            diff.afterRevisionId && (
              <RevisionImagePair
                fileId={fileId}
                beforeRevisionId={diff.beforeRevisionId}
                afterRevisionId={diff.afterRevisionId}
              />
            )}
        </div>
      )}
    </div>
  );
};

interface CommentThreadsPaneProps {
  fileId: string;
  format: DocumentPreviewFormat;
  access: DocumentAccessSummary;
  threads: DocumentCommentThreadView[];
  activeThreadId: string | null;
  onSelectThread: (thread: DocumentCommentThreadView) => void;
  composerOpen: boolean;
  onCancelComposer: () => void;
  selectedAnchor: DocumentAnchor | null;
  editIntent: DocumentEditIntent;
  onChangeEditIntent: (intent: DocumentEditIntent) => void;
  reanchoringThreadId: string | null;
  onStartReanchor: (threadId: string | null) => void;
  onConfirmReanchor: (threadId: string) => void;
  onCreateThread: (payload: {
    body: string;
    editIntent: DocumentEditIntent;
  }) => Promise<boolean>;
  onReplyThread: (
    threadId: string,
    payload: {
      body: string;
      editIntent: DocumentEditIntent;
    }
  ) => Promise<boolean>;
  onResolveThread: (threadId: string) => Promise<void>;
  onReopenThread: (threadId: string) => Promise<void>;
  onRestoreRevision: (revisionId: string) => Promise<void>;
  submitting: boolean;
}

export const CommentThreadsPane: React.FC<CommentThreadsPaneProps> = ({
  fileId,
  format,
  access,
  threads,
  activeThreadId,
  onSelectThread,
  composerOpen,
  onCancelComposer,
  selectedAnchor,
  editIntent,
  onChangeEditIntent,
  reanchoringThreadId,
  onStartReanchor,
  onConfirmReanchor,
  onCreateThread,
  onReplyThread,
  onResolveThread,
  onReopenThread,
  onRestoreRevision,
  submitting,
}) => {
  const { t, i18n } = useTranslation();
  const user = useAuthStore(state => state.user);
  const displayName =
    user?.username ||
    t('documentReview.drive.reviewer', { defaultValue: 'Reviewer' });
  const userInitial = displayName.trim().charAt(0).toUpperCase() || 'U';

  const [newBody, setNewBody] = useState('');
  const [replyBodies, setReplyBodies] = useState<Record<string, string>>({});
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);

  const canWrite = access.canWrite && !access.lockBlocked;

  const formatTimestamp = (ts: number) =>
    new Date(ts).toLocaleTimeString(i18n.language, {
      hour: 'numeric',
      minute: '2-digit',
    });

  const submitNewComment = async () => {
    if (!selectedAnchor || !newBody.trim() || submitting) return;
    const text = newBody.trim();
    const ok = await onCreateThread({
      body: text,
      editIntent: format === 'image' ? editIntent : 'edit_content',
    });
    if (ok) {
      setNewBody('');
    }
  };

  return (
    <div
      aria-label={t('documentReview.comments.title', {
        defaultValue: 'Comments & AI Edits',
      })}
      className='flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3'
    >
      {/* Re-anchor bar when resolving a concurrent conflict */}
      {reanchoringThreadId && (
        <div className='rounded-2xl border border-amber-500/40 bg-surface p-3 shadow-lg text-xs'>
          <div className='font-medium text-ink'>
            {t('documentReview.comments.reanchorPrompt', {
              defaultValue:
                'Select the new target region in the document, then confirm.',
            })}
          </div>
          <div className='mt-2 flex justify-end gap-2'>
            <button
              type='button'
              onClick={() => onStartReanchor(null)}
              className='rounded-full px-3 py-1 text-xs text-ink-muted hover:bg-surface-subtle'
            >
              {t('common.cancel')}
            </button>
            <button
              type='button'
              disabled={!selectedAnchor || submitting}
              onClick={() => onConfirmReanchor(reanchoringThreadId)}
              className='rounded-full bg-primary-600 px-3 py-1 text-xs font-medium text-white disabled:opacity-50'
            >
              {t('documentReview.comments.confirmReanchor', {
                defaultValue: 'Attach to selected region',
              })}
            </button>
          </div>
        </div>
      )}

      {/* Google Drive floating composer card when user clicks '+' / 'Comment' */}
      {composerOpen && selectedAnchor && (
        <div
          data-testid='drive-comment-composer'
          className='rounded-2xl border border-line bg-surface p-3.5 shadow-xl'
        >
          <div className='mb-2.5 flex items-center gap-2.5'>
            <span className='flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary-600 text-xs font-semibold text-white'>
              {userInitial}
            </span>
            <div className='min-w-0 flex-1'>
              <div className='truncate text-xs font-semibold text-ink'>
                {displayName}
              </div>
              {selectedAnchor.quote && (
                <div className='truncate text-[10px] text-amber-700 dark:text-amber-300'>
                  &ldquo;{selectedAnchor.quote.slice(0, 60)}&rdquo;
                </div>
              )}
            </div>
          </div>

          <textarea
            value={newBody}
            onChange={e => setNewBody(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void submitNewComment();
              }
            }}
            rows={2}
            disabled={submitting}
            autoFocus
            placeholder={
              canWrite
                ? t('documentReview.drive.commentPlaceholder', {
                    defaultValue: 'Comment or ask AI to edit...',
                  })
                : t('documentReview.comments.placeholderReadOnly', {
                    defaultValue: 'Add a comment (view only)...',
                  })
            }
            className='w-full resize-none rounded-xl border-2 border-primary-500/70 bg-canvas px-3 py-2 text-xs text-ink placeholder:text-ink-subtle focus:outline-hidden'
          />

          {format === 'image' && canWrite && (
            <div className='mt-2 flex items-center gap-1 text-[10px]'>
              <button
                type='button'
                onClick={() => onChangeEditIntent('annotate')}
                className={cn(
                  'rounded-full px-2.5 py-0.5 font-medium transition-colors',
                  editIntent === 'annotate'
                    ? 'bg-primary-600 text-white'
                    : 'bg-surface-subtle text-ink-muted'
                )}
              >
                {t('documentReview.intent.annotate', {
                  defaultValue: 'Annotate only',
                })}
              </button>
              <button
                type='button'
                onClick={() => onChangeEditIntent('edit_content')}
                className={cn(
                  'rounded-full px-2.5 py-0.5 font-medium transition-colors',
                  editIntent === 'edit_content'
                    ? 'bg-primary-600 text-white'
                    : 'bg-surface-subtle text-ink-muted'
                )}
              >
                {t('documentReview.intent.editContent', {
                  defaultValue: 'Edit pixels',
                })}
              </button>
            </div>
          )}

          <div className='mt-2.5 flex items-center justify-end gap-2'>
            <button
              type='button'
              onClick={() => {
                setNewBody('');
                onCancelComposer();
              }}
              className='rounded-full px-3 py-1 text-xs font-medium text-primary-600 hover:bg-primary-500/10 dark:text-primary-400'
            >
              {t('common.cancel')}
            </button>
            <button
              type='button'
              data-testid='create-thread-submit'
              disabled={!newBody.trim() || submitting}
              onClick={() => void submitNewComment()}
              className='inline-flex items-center gap-1 rounded-full bg-primary-600 px-3.5 py-1 text-xs font-medium text-white hover:bg-primary-500 disabled:opacity-40'
            >
              {submitting && <Loader2 className='h-3 w-3 animate-spin' />}
              {t('documentReview.comments.addComment', {
                defaultValue: 'Comment',
              })}
            </button>
          </div>
        </div>
      )}

      {/* Posted Google Drive floating comment cards */}
      {threads.map(th => {
        const isActive = th.id === activeThreadId;
        const firstUserMsg = th.messages.find(m => m.authorKind === 'user');
        const authorLabel =
          firstUserMsg?.authorUserId === user?.id
            ? displayName
            : firstUserMsg?.authorUserId || displayName;
        const avatarChar = authorLabel.trim().charAt(0).toUpperCase() || 'R';
        const replyText = replyBodies[th.id] ?? '';

        return (
          <div
            key={th.id}
            data-testid={`thread-card-${th.id}`}
            onClick={() => onSelectThread(th)}
            className={cn(
              'relative cursor-pointer rounded-2xl border bg-surface p-3.5 shadow-md transition-all',
              isActive
                ? 'border-primary-500/70 ring-1 ring-primary-500/30 shadow-lg'
                : 'border-line hover:border-line/80'
            )}
          >
            {/* Card header */}
            <div className='flex items-start justify-between gap-2'>
              <div className='flex min-w-0 items-center gap-2'>
                <span className='flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary-600 text-xs font-semibold text-white'>
                  {avatarChar}
                </span>
                <div className='min-w-0'>
                  <div className='truncate text-xs font-semibold text-ink'>
                    {authorLabel}
                  </div>
                  <div className='text-[10px] text-ink-subtle'>
                    {formatTimestamp(th.createdAt)}
                  </div>
                </div>
              </div>

              <div
                className='flex shrink-0 items-center gap-0.5'
                onClick={e => e.stopPropagation()}
              >
                {access.canResolve && th.status !== 'resolved' && (
                  <button
                    type='button'
                    disabled={th.status === 'ai_processing'}
                    onClick={() => void onResolveThread(th.id)}
                    title={t('documentReview.comments.resolve', {
                      defaultValue: 'Resolve',
                    })}
                    aria-label={t('documentReview.comments.resolve', {
                      defaultValue: 'Resolve',
                    })}
                    className='rounded-full p-1 text-primary-600 hover:bg-primary-500/10 disabled:opacity-40 dark:text-primary-400'
                  >
                    <Check className='h-4 w-4' />
                  </button>
                )}

                <div className='relative'>
                  <button
                    type='button'
                    onClick={() =>
                      setMenuOpenId(cur => (cur === th.id ? null : th.id))
                    }
                    className='rounded-full p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink'
                    aria-label='More actions'
                  >
                    <MoreVertical className='h-3.5 w-3.5' />
                  </button>
                  {menuOpenId === th.id && (
                    <div className='absolute end-0 top-7 z-30 w-40 rounded-xl border border-line bg-surface py-1 shadow-xl text-xs'>
                      {th.status === 'resolved' && access.canResolve && (
                        <button
                          type='button'
                          onClick={() => {
                            setMenuOpenId(null);
                            void onReopenThread(th.id);
                          }}
                          className='block w-full px-3 py-1.5 text-start text-ink hover:bg-surface-subtle'
                        >
                          {t('documentReview.comments.reopen', {
                            defaultValue: 'Reopen',
                          })}
                        </button>
                      )}
                      {th.anchorStatus === 'conflict' && canWrite && (
                        <button
                          type='button'
                          onClick={() => {
                            setMenuOpenId(null);
                            onStartReanchor(th.id);
                          }}
                          className='block w-full px-3 py-1.5 text-start text-ink hover:bg-surface-subtle'
                        >
                          {t('documentReview.comments.reselectRegion', {
                            defaultValue: 'Re-select region',
                          })}
                        </button>
                      )}
                      <button
                        type='button'
                        onClick={() => {
                          setMenuOpenId(null);
                          void onRestoreRevision(th.revisionId);
                        }}
                        disabled={!canWrite}
                        className='block w-full px-3 py-1.5 text-start text-ink hover:bg-surface-subtle disabled:opacity-40'
                      >
                        {t('documentReview.restoreRevision', {
                          defaultValue: 'Restore this version',
                        })}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {th.anchorStatus === 'conflict' && (
              <div className='mt-2 rounded-lg border border-red-500/35 bg-red-500/10 p-2 text-[11px] text-red-700 dark:text-red-300'>
                <div className='flex items-start gap-1.5'>
                  <AlertTriangle className='mt-0.5 h-3.5 w-3.5 shrink-0' />
                  <span>{th.conflictDetail}</span>
                </div>
                {canWrite && (
                  <button
                    type='button'
                    onClick={e => {
                      e.stopPropagation();
                      onStartReanchor(th.id);
                    }}
                    className='mt-1.5 rounded-full bg-red-600 px-2.5 py-0.5 text-[10px] font-medium text-white'
                  >
                    {t('documentReview.comments.reselectRegion', {
                      defaultValue: 'Re-select region',
                    })}
                  </button>
                )}
              </div>
            )}

            {/* Thread messages */}
            <div className='mt-2.5 space-y-2'>
              {th.messages.map(msg => (
                <div
                  key={msg.id}
                  className={cn(
                    'text-xs leading-relaxed',
                    msg.authorKind === 'ai'
                      ? 'rounded-xl bg-surface-subtle/80 p-2.5 text-ink'
                      : msg.authorKind === 'system'
                        ? 'text-[11px] text-ink-muted'
                        : 'text-ink'
                  )}
                >
                  {msg.authorKind === 'ai' && (
                    <div className='mb-1 flex items-center gap-1 text-[10px] font-medium text-primary-600 dark:text-primary-400'>
                      <Sparkles className='h-3 w-3' />
                      <span>AI</span>
                    </div>
                  )}
                  <div className='whitespace-pre-wrap'>
                    {msg.promptKind === 'pdf_word_offer'
                      ? t('documentReview.drive.pdfWordOffer')
                      : msg.body}
                  </div>
                  {msg.diff?.generatedDocument && (
                    <button
                      type='button'
                      className='mt-2 max-w-full break-all rounded-md border border-line px-2 py-1 text-start hover:bg-surface focus-visible:outline-2'
                      onClick={() => {
                        const file = msg.diff?.generatedDocument;
                        if (file)
                          useAppStore.getState().openDocumentPreview({
                            fileId: file.id,
                            sourceKind: 'document',
                            filename: file.filename,
                          });
                      }}
                    >
                      {msg.diff.generatedDocument.filename}
                    </button>
                  )}
                  {msg.diff && msg.diff.kind !== 'conversion' && (
                    <CompactDiffDetails
                      fileId={fileId}
                      diff={msg.diff}
                      canRestore={canWrite}
                      onRestoreRevision={onRestoreRevision}
                    />
                  )}
                </div>
              ))}

              {th.status === 'ai_processing' && (
                <div className='flex items-center gap-1.5 rounded-xl bg-primary-500/8 px-2.5 py-2 text-[11px] text-primary-600 dark:text-primary-400'>
                  <Loader2 className='h-3 w-3 animate-spin' />
                  <span>
                    {t('documentReview.drive.aiReading', {
                      defaultValue: 'AI is reading and updating if needed...',
                    })}
                  </span>
                </div>
              )}
            </div>

            {/* Clean inline reply pill when active */}
            {th.status !== 'resolved' &&
              th.anchorStatus !== 'conflict' &&
              isActive && (
                <div
                  className='mt-2.5 flex items-center gap-1.5'
                  onClick={e => e.stopPropagation()}
                >
                  <input
                    type='text'
                    value={replyText}
                    onChange={e =>
                      setReplyBodies(prev => ({
                        ...prev,
                        [th.id]: e.target.value,
                      }))
                    }
                    onKeyDown={e => {
                      if (
                        e.key === 'Enter' &&
                        replyText.trim() &&
                        !submitting
                      ) {
                        e.preventDefault();
                        const body = replyText.trim();
                        void onReplyThread(th.id, {
                          body,
                          editIntent:
                            format === 'image' ? editIntent : 'edit_content',
                        }).then(ok => {
                          if (ok) {
                            setReplyBodies(prev => ({ ...prev, [th.id]: '' }));
                          }
                        });
                      }
                    }}
                    disabled={submitting}
                    placeholder={t('documentReview.drive.replyPlaceholder', {
                      defaultValue: 'Reply...',
                    })}
                    className='min-w-0 flex-1 rounded-full border border-line bg-canvas px-3 py-1 text-xs text-ink placeholder:text-ink-subtle focus:border-primary-500 focus:outline-hidden'
                  />
                  {replyText.trim() && (
                    <button
                      type='button'
                      disabled={submitting}
                      onClick={() => {
                        const body = replyText.trim();
                        if (!body) return;
                        void onReplyThread(th.id, {
                          body,
                          editIntent:
                            format === 'image' ? editIntent : 'edit_content',
                        }).then(ok => {
                          if (ok) {
                            setReplyBodies(prev => ({ ...prev, [th.id]: '' }));
                          }
                        });
                      }}
                      className='rounded-full bg-primary-600 p-1.5 text-white hover:bg-primary-500 disabled:opacity-40'
                      aria-label={t('common.send', { defaultValue: 'Send' })}
                    >
                      <Send className='h-3 w-3' />
                    </button>
                  )}
                </div>
              )}
          </div>
        );
      })}
    </div>
  );
};
