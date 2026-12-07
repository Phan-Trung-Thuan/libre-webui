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

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import {
  AlertTriangle,
  Download,
  Eye,
  FileText,
  FileWarning,
  GripVertical,
  History,
  Loader2,
  Lock,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  RotateCcw,
  Unlock,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { isRTL } from '@/i18n';
import { useAppStore } from '@/store/appStore';
import { useChatStore } from '@/store/chatStore';
import { MessageContent } from '@/components/ui';
import {
  AUTO_CHAT_MODEL,
  chatModelSelectionFromModel,
} from '@/utils/chatModelSelection';
import type {
  DocumentAnchor,
  DocumentCommentThreadView,
  DocumentEditIntent,
  DocumentPreviewPayload,
  DocxBlockPreview,
  ManualOfficeEdit,
} from '@/types/documentReview';
import { documentReviewApi } from '@/utils/api';
import { isHttpError } from '@/utils/api/client';
import { snapshotXlsxRange } from '@/utils/documentReview';
import { cn } from '@/utils';
import { DocxPreviewRenderer } from './DocxPreviewRenderer';
import { XlsxPreviewRenderer } from './XlsxPreviewRenderer';
import { PptxPreviewRenderer } from './PptxPreviewRenderer';
import { PdfPreviewRenderer } from './PdfPreviewRenderer';
import { ImagePreviewRenderer } from './ImagePreviewRenderer';
import { MarkdownHtmlPreviewRenderer } from './MarkdownHtmlPreviewRenderer';
import { CommentThreadsPane } from './CommentThreadsPane';

const MIN_PANEL_WIDTH = 440;
const MIN_CHAT_WIDTH = 340;
const OFFICE_AUTOSAVE_MS = 3000;

interface OfficeAutosaveQueue {
  fileId: string;
  format: 'docx' | 'xlsx';
  revisionId: string;
  changes: Map<string, string>;
  lastInputAt: number;
  timer?: number;
  saving?: Promise<boolean>;
}

interface PendingRemoteConsentState {
  providerLabel: string;
  kind: 'create' | 'reply';
  threadId?: string;
  body: string;
  editIntent: DocumentEditIntent;
  resolve: (completed: boolean) => void;
}

function parseDocumentReviewError(err: unknown): {
  code?: string;
  message: string;
  providerLabel?: string;
} {
  if (
    isHttpError(err) &&
    err.response?.data &&
    typeof err.response.data === 'object'
  ) {
    const payload = err.response.data as {
      code?: unknown;
      error?: unknown;
      data?: { providerLabel?: unknown };
    };
    return {
      code: typeof payload.code === 'string' ? payload.code : undefined,
      message:
        typeof payload.error === 'string' && payload.error
          ? payload.error
          : err.message,
      providerLabel:
        typeof payload.data?.providerLabel === 'string'
          ? payload.data.providerLabel
          : undefined,
    };
  }
  return {
    message: err instanceof Error ? err.message : 'Comment request failed',
  };
}

export const DocumentPreviewPanel: React.FC = () => {
  const { t, i18n } = useTranslation();
  const rtl = isRTL(i18n.language);
  const {
    documentPreviewOpen,
    documentPreviewTarget,
    documentPreviewFullscreen,
    documentPreviewWidth,
    closeDocumentPreview,
    toggleDocumentPreviewFullscreen,
    setDocumentPreviewWidth,
    setDocumentPreviewResizing,
  } = useAppStore();

  const { models, selectedModel } = useChatStore();
  const draft = useAppStore(state => state.documentPreviewDraft);
  const isDraft = draft !== null;
  const draftViewport = useRef<HTMLDivElement>(null);
  const followDraft = useRef(true);
  useEffect(() => {
    if (draftViewport.current && followDraft.current) {
      draftViewport.current.scrollTop = draftViewport.current.scrollHeight;
    }
  }, [draft]);

  const [payload, setPayload] = useState<DocumentPreviewPayload | null>(null);
  const [threads, setThreads] = useState<DocumentCommentThreadView[]>([]);
  const [includeResolved, setIncludeResolved] = useState(false);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [officeDrafts, setOfficeDrafts] = useState<Record<string, string>>({});
  const officeQueue = useRef<OfficeAutosaveQueue | null>(null);
  const officeHasDraft = Object.keys(officeDrafts).length > 0;
  useEffect(() => {
    if (!officeHasDraft) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [officeHasDraft]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [selectedAnchor, setSelectedAnchor] = useState<DocumentAnchor | null>(
    null
  );
  const [anchorOffsetY, setAnchorOffsetY] = useState<number | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [editIntent, setEditIntent] =
    useState<DocumentEditIntent>('edit_content');
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [reanchoringThreadId, setReanchoringThreadId] = useState<string | null>(
    null
  );
  const [pendingRemoteConsent, setPendingRemoteConsent] =
    useState<PendingRemoteConsentState | null>(null);
  const pendingConsentResolveRef = useRef<
    ((completed: boolean) => void) | null
  >(null);

  useEffect(() => {
    pendingConsentResolveRef.current = pendingRemoteConsent?.resolve ?? null;
  }, [pendingRemoteConsent]);

  useEffect(() => {
    if (!documentPreviewOpen && pendingConsentResolveRef.current) {
      pendingConsentResolveRef.current(false);
      pendingConsentResolveRef.current = null;
      setPendingRemoteConsent(null);
    }
  }, [documentPreviewOpen]);

  useEffect(() => {
    return () => {
      if (pendingConsentResolveRef.current) {
        pendingConsentResolveRef.current(false);
        pendingConsentResolveRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!pendingRemoteConsent) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        pendingRemoteConsent.resolve(false);
        setPendingRemoteConsent(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingRemoteConsent]);

  // Preserved viewport coordinates across AI revisions
  const [zoom, setZoom] = useState(1);
  const [activePage, setActivePage] = useState(
    documentPreviewTarget?.initialPage ?? 1
  );
  const [activeSlideIndex, setActiveSlideIndex] = useState(1);
  const [activeSheetName, setActiveSheetName] = useState(
    documentPreviewTarget?.initialSheet ?? ''
  );

  const canvasContainerRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef<number>(0);

  const activeAiSelection = useMemo(() => {
    if (selectedModel === AUTO_CHAT_MODEL) {
      return {
        model: AUTO_CHAT_MODEL,
        providerSelection: { providerType: 'ollama' as const },
      };
    }
    const modelObj =
      models.find(m => m.name === selectedModel) ?? models[0] ?? null;
    if (!modelObj) {
      return {
        model: selectedModel || 'default',
        providerSelection: undefined,
      };
    }
    const sel = chatModelSelectionFromModel(modelObj);
    return {
      model: sel.model,
      providerSelection: {
        providerType: sel.providerType,
        providerId: sel.providerId,
      },
    };
  }, [models, selectedModel]);

  const loadDocumentAndThreads = useCallback(
    async (overrideRevisionId?: string) => {
      if (!documentPreviewTarget) return;
      try {
        setLoading(true);
        setLoadError(null);
        const [previewRes, threadsRes] = await Promise.all([
          documentReviewApi.openPreview(documentPreviewTarget.fileId, {
            revisionId:
              overrideRevisionId ?? documentPreviewTarget.initialRevisionId,
            sourceKind: documentPreviewTarget.sourceKind,
            taskId: documentPreviewTarget.workTaskId,
            workPath: documentPreviewTarget.workPath,
          }),
          documentReviewApi.listThreads(
            documentPreviewTarget.fileId,
            includeResolved
          ),
        ]);

        if (!previewRes.success || !previewRes.data) {
          throw new Error(
            previewRes.error || 'Failed to load document preview'
          );
        }
        const data = previewRes.data;
        setPayload(data);
        setThreads(
          threadsRes.success && threadsRes.data ? threadsRes.data : []
        );

        if (data.xlsx?.sheets.length) {
          setActiveSheetName(
            current => current || data.xlsx?.sheets[0]?.name || ''
          );
        }
      } catch (err) {
        setLoadError(parseDocumentReviewError(err).message);
      } finally {
        setLoading(false);
      }
    },
    [documentPreviewTarget, includeResolved]
  );

  useEffect(() => {
    if (!documentPreviewOpen || !documentPreviewTarget || isDraft) return;
    const timer = setTimeout(() => void loadDocumentAndThreads(), 0);
    return () => clearTimeout(timer);
  }, [
    documentPreviewOpen,
    documentPreviewTarget,
    isDraft,
    loadDocumentAndThreads,
  ]);

  useEffect(() => {
    const el = canvasContainerRef.current;
    if (el && savedScrollTopRef.current > 0) {
      el.scrollTop = savedScrollTopRef.current;
    }
  }, [payload?.revision.id]);

  const handleSelectAnchor = useCallback(
    (anchor: DocumentAnchor, clientY?: number) => {
      setSelectedAnchor(anchor);
      if (reanchoringThreadId) {
        setComposerOpen(false);
        return;
      }
      if (typeof clientY === 'number' && canvasContainerRef.current) {
        const bounds = canvasContainerRef.current.getBoundingClientRect();
        const relativeY = Math.max(
          24,
          Math.min(bounds.height - 64, clientY - bounds.top - 12)
        );
        setAnchorOffsetY(relativeY);
      } else {
        setAnchorOffsetY(80);
      }
    },
    [reanchoringThreadId]
  );

  const clearPdfDraft = () => {
    if (composerOpen || reanchoringThreadId || anchorOffsetY === null) return;
    setSelectedAnchor(null);
    setAnchorOffsetY(null);
  };

  const startResize = (clientXStart: number) => {
    const startWidth = documentPreviewWidth;
    setDocumentPreviewResizing(true);

    const onMove = (e: MouseEvent) => {
      const delta = rtl ? e.clientX - clientXStart : clientXStart - e.clientX;
      const maxWidth = Math.max(
        MIN_PANEL_WIDTH,
        window.innerWidth - MIN_CHAT_WIDTH
      );
      setDocumentPreviewWidth(
        Math.max(MIN_PANEL_WIDTH, Math.min(maxWidth, startWidth + delta))
      );
    };

    const onUp = () => {
      setDocumentPreviewResizing(false);
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };

    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  };

  const handleDownloadOriginal = async () => {
    if (!payload) return;
    try {
      const blob = await documentReviewApi.fetchRevisionBlob(
        payload.fileId,
        payload.revision.id,
        true
      );
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = payload.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to download document'
      );
    }
  };

  const canEditOffice = Boolean(
    payload?.access.canWrite &&
    !payload.access.lockBlocked &&
    payload.sourceKind !== 'work' &&
    (payload.format === 'docx' || payload.format === 'xlsx') &&
    (!payload.revisions.length ||
      payload.revisions[payload.revisions.length - 1]?.id ===
        payload.revision.id)
  );
  function scheduleOfficeSave(queue: OfficeAutosaveQueue) {
    window.clearTimeout(queue.timer);
    if (!queue.changes.size) return;
    queue.timer = window.setTimeout(
      () => {
        queue.timer = undefined;
        void flushOfficeDraft(queue);
      },
      Math.max(0, OFFICE_AUTOSAVE_MS - (Date.now() - queue.lastInputAt))
    );
  }

  function flushOfficeDraft(queue: OfficeAutosaveQueue): Promise<boolean> {
    if (queue.saving) return queue.saving;
    window.clearTimeout(queue.timer);
    queue.timer = undefined;
    const batch = new Map([...queue.changes].slice(0, 100));
    if (!batch.size) return Promise.resolve(true);
    queue.saving = (async () => {
      try {
        const result = await documentReviewApi.createRevision(queue.fileId, {
          officeEdit:
            queue.format === 'docx'
              ? {
                  kind: 'docx_autosave',
                  baseRevisionId: queue.revisionId,
                  value: '',
                  paragraphs: Object.fromEntries(batch),
                }
              : {
                  kind: 'xlsx_autosave',
                  baseRevisionId: queue.revisionId,
                  value: '',
                  cells: Array.from(batch, ([key, value]) => {
                    const [sheetName, cell] = JSON.parse(key) as [
                      string,
                      string,
                    ];
                    return { sheetName, cell, value };
                  }),
                },
        });
        if (!result.success || !result.data)
          throw new Error(result.error || t('common.error'));
        queue.revisionId = result.data.revision.id;
        for (const [id, value] of batch) {
          if (queue.changes.get(id) === value) queue.changes.delete(id);
        }
        const preview = result.data.preview;
        setPayload(preview);
        if (preview.xlsx) {
          setSelectedAnchor(anchor => {
            if (anchor?.kind !== 'xlsx_range') return anchor;
            const sheet = preview.xlsx?.sheets.find(
              item => item.name === anchor.sheetName
            );
            if (!sheet) return anchor;
            return {
              ...anchor,
              cellSnapshot: snapshotXlsxRange(sheet, anchor.range),
            };
          });
        }
        setOfficeDrafts(Object.fromEntries(queue.changes));
        if (queue.changes.size) scheduleOfficeSave(queue);
        return true;
      } catch (error) {
        toast.error(parseDocumentReviewError(error).message);
        return false;
      } finally {
        queue.saving = undefined;
      }
    })();
    return queue.saving;
  }

  const queueOfficeEdit = (key: string, original: string, value: string) => {
    if (
      !payload ||
      !canEditOffice ||
      submitting ||
      (payload.format !== 'docx' && payload.format !== 'xlsx')
    )
      return;
    const queue: OfficeAutosaveQueue = (officeQueue.current ??= {
      fileId: payload.fileId,
      format: payload.format,
      revisionId: payload.revision.id,
      changes: new Map<string, string>(),
      lastInputAt: Date.now(),
    });
    if (!queue.changes.size && !queue.saving)
      queue.revisionId = payload.revision.id;
    if (value === original && !queue.saving) queue.changes.delete(key);
    else queue.changes.set(key, value);
    queue.lastInputAt = Date.now();
    setOfficeDrafts(Object.fromEntries(queue.changes));
    if (payload.format === 'docx') {
      setSelectedAnchor(null);
      setAnchorOffsetY(null);
    }
    scheduleOfficeSave(queue);
  };

  const closePreview = async () => {
    const queue = officeQueue.current;
    while (queue?.changes.size) if (!(await flushOfficeDraft(queue))) return;
    closeDocumentPreview();
  };
  const persistOfficeEdit = async (input: ManualOfficeEdit) => {
    if (
      !payload ||
      !canEditOffice ||
      submitting ||
      officeQueue.current?.changes.size
    )
      return;
    try {
      setSubmitting(true);
      const res = await documentReviewApi.createRevision(payload.fileId, {
        officeEdit: input,
      });
      if (!res.success || !res.data)
        throw new Error(res.error || t('common.error'));
      setPayload(res.data.preview);
      if (
        input.kind === 'xlsx_structure' ||
        (input.kind === 'docx_paragraph' && input.value.includes('\n'))
      ) {
        setSelectedAnchor(null);
        setAnchorOffsetY(null);
      }
      toast.success(t('notes.saved'));
    } catch (err) {
      toast.error(parseDocumentReviewError(err).message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleRestoreRevision = async (revisionId: string) => {
    if (!payload || officeHasDraft) return;
    savedScrollTopRef.current = canvasContainerRef.current?.scrollTop ?? 0;
    try {
      setSubmitting(true);
      const res = await documentReviewApi.restoreRevision(
        payload.fileId,
        revisionId
      );
      if (!res.success || !res.data) {
        throw new Error(res.error || 'Failed to restore revision');
      }
      setPayload(res.data);
      const threadsRes = await documentReviewApi.listThreads(
        payload.fileId,
        includeResolved
      );
      if (threadsRes.success && threadsRes.data) {
        setThreads(threadsRes.data);
      }
      toast.success(
        t('documentReview.notifications.restored', {
          rev: res.data.revision.revisionNumber,
          defaultValue: 'Restored as revision #{{rev}}',
        })
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to restore revision'
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleLock = async () => {
    if (!payload) return;
    try {
      setSubmitting(true);
      if (payload.access.isLocked) {
        await documentReviewApi.releaseLock(payload.fileId);
      } else {
        await documentReviewApi.acquireLock(
          payload.fileId,
          'Locked for focused editing'
        );
      }
      await loadDocumentAndThreads(payload.revision.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to toggle lock');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSelectThread = (th: DocumentCommentThreadView) => {
    setActiveThreadId(th.id);
    setSelectedAnchor(th.anchor);
    setAnchorOffsetY(null);
    if (th.anchor.page) setActivePage(th.anchor.page);
    if (th.anchor.slideIndex) setActiveSlideIndex(th.anchor.slideIndex);
    if (th.anchor.sheetName) setActiveSheetName(th.anchor.sheetName);
    if (th.anchor.blockId) {
      document
        .getElementById(`docx-block-${th.anchor.blockId}`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  const submitCreateThread = async (
    form: {
      body: string;
      editIntent: DocumentEditIntent;
    },
    options: {
      autoAi: boolean;
      allowRemoteProviderConsent: boolean;
    }
  ): Promise<boolean> => {
    if (!payload || !selectedAnchor) return false;
    savedScrollTopRef.current = canvasContainerRef.current?.scrollTop ?? 0;
    let awaitedConsentPrompt: Promise<boolean>;
    try {
      setSubmitting(true);
      const res = await documentReviewApi.createThread(payload.fileId, {
        revisionId: payload.revision.id,
        anchor: selectedAnchor,
        body: form.body,
        editIntent: form.editIntent,
        autoAi: options.autoAi,
        model: activeAiSelection.model,
        providerSelection: activeAiSelection.providerSelection,
        allowRemoteProviderConsent: options.allowRemoteProviderConsent,
        sourceKind: payload.sourceKind,
      });
      if (!res.success || !res.data) {
        throw new Error(res.error || 'Failed to post comment');
      }
      setComposerOpen(false);
      setAnchorOffsetY(null);
      setActiveThreadId(res.data.thread.id);
      if (res.data.createdRevision) {
        await loadDocumentAndThreads(res.data.createdRevision.id);
      } else {
        await loadDocumentAndThreads(payload.revision.id);
      }
      return true;
    } catch (err) {
      const parsed = parseDocumentReviewError(err);
      if (
        options.autoAi &&
        !options.allowRemoteProviderConsent &&
        parsed.code === 'DOCUMENT_REMOTE_PROVIDER_CONSENT_REQUIRED'
      ) {
        awaitedConsentPrompt = new Promise<boolean>(resolve => {
          setPendingRemoteConsent({
            providerLabel: parsed.providerLabel || activeAiSelection.model,
            kind: 'create',
            body: form.body,
            editIntent: form.editIntent,
            resolve,
          });
        });
      } else {
        toast.error(parsed.message);
        await loadDocumentAndThreads();
        return false;
      }
    } finally {
      setSubmitting(false);
    }
    return awaitedConsentPrompt;
  };

  const handleCreateThread = (form: {
    body: string;
    editIntent: DocumentEditIntent;
  }): Promise<boolean> =>
    submitCreateThread(form, {
      autoAi: true,
      allowRemoteProviderConsent: false,
    });

  const submitReplyThread = async (
    threadId: string,
    form: {
      body: string;
      editIntent: DocumentEditIntent;
    },
    options: {
      autoAi: boolean;
      allowRemoteProviderConsent: boolean;
    }
  ): Promise<boolean> => {
    if (!payload) return false;
    savedScrollTopRef.current = canvasContainerRef.current?.scrollTop ?? 0;
    let awaitedConsentPrompt: Promise<boolean>;
    try {
      setSubmitting(true);
      const res = await documentReviewApi.replyToThread(threadId, {
        body: form.body,
        editIntent: form.editIntent,
        autoAi: options.autoAi,
        model: activeAiSelection.model,
        providerSelection: activeAiSelection.providerSelection,
        allowRemoteProviderConsent: options.allowRemoteProviderConsent,
        baseRevisionId: payload.revision.id,
      });
      if (!res.success || !res.data) {
        throw new Error(res.error || 'Failed to reply');
      }
      if (res.data.createdRevision) {
        await loadDocumentAndThreads(res.data.createdRevision.id);
      } else {
        await loadDocumentAndThreads(payload.revision.id);
      }
      return true;
    } catch (err) {
      const parsed = parseDocumentReviewError(err);
      if (
        options.autoAi &&
        !options.allowRemoteProviderConsent &&
        parsed.code === 'DOCUMENT_REMOTE_PROVIDER_CONSENT_REQUIRED'
      ) {
        awaitedConsentPrompt = new Promise<boolean>(resolve => {
          setPendingRemoteConsent({
            providerLabel: parsed.providerLabel || activeAiSelection.model,
            kind: 'reply',
            threadId,
            body: form.body,
            editIntent: form.editIntent,
            resolve,
          });
        });
      } else {
        toast.error(parsed.message);
        await loadDocumentAndThreads();
        return false;
      }
    } finally {
      setSubmitting(false);
    }
    return awaitedConsentPrompt;
  };

  const handleReplyThread = (
    threadId: string,
    form: {
      body: string;
      editIntent: DocumentEditIntent;
    }
  ): Promise<boolean> =>
    submitReplyThread(threadId, form, {
      autoAi: true,
      allowRemoteProviderConsent: false,
    });

  const handleRemoteConsentDecision = async (
    decision: 'cancel' | 'without_ai' | 'confirm'
  ) => {
    if (!pendingRemoteConsent) return;
    const current = pendingRemoteConsent;
    setPendingRemoteConsent(null);

    if (decision === 'cancel') {
      current.resolve(false);
      return;
    }

    const opts =
      decision === 'confirm'
        ? { autoAi: true, allowRemoteProviderConsent: true }
        : { autoAi: false, allowRemoteProviderConsent: false };

    const ok =
      current.kind === 'create'
        ? await submitCreateThread(
            { body: current.body, editIntent: current.editIntent },
            opts
          )
        : await submitReplyThread(
            current.threadId!,
            { body: current.body, editIntent: current.editIntent },
            opts
          );
    current.resolve(ok);
  };

  if (!documentPreviewOpen) return null;

  const hasRightMargin =
    composerOpen || threads.length > 0 || Boolean(reanchoringThreadId);

  const panelNode = (
    <section
      data-testid='document-preview-panel'
      aria-label={t('documentReview.panelLabel', {
        defaultValue: 'Document Preview & Review',
      })}
      style={
        documentPreviewFullscreen
          ? undefined
          : { width: `${documentPreviewWidth}px` }
      }
      className={cn(
        'fixed top-0 bottom-0 z-[70] flex flex-col border-s border-line bg-canvas shadow-2xl',
        documentPreviewFullscreen ? 'inset-0 w-full' : 'end-0 max-w-full'
      )}
    >
      {!documentPreviewFullscreen && (
        <div
          role='separator'
          aria-orientation='vertical'
          tabIndex={0}
          onMouseDown={e => startResize(e.clientX)}
          onKeyDown={e => {
            if (e.key === 'ArrowLeft') {
              setDocumentPreviewWidth(
                Math.min(
                  window.innerWidth - MIN_CHAT_WIDTH,
                  documentPreviewWidth + (rtl ? -24 : 24)
                )
              );
            } else if (e.key === 'ArrowRight') {
              setDocumentPreviewWidth(
                Math.max(
                  MIN_PANEL_WIDTH,
                  documentPreviewWidth + (rtl ? 24 : -24)
                )
              );
            }
          }}
          className='absolute inset-y-0 start-0 z-20 flex w-2 -translate-x-1/2 cursor-col-resize items-center justify-center hover:bg-primary-500/20 focus-visible:bg-primary-500/30 focus-visible:outline-hidden'
          title={t('documentReview.resizePanel', {
            defaultValue: 'Resize document panel',
          })}
        >
          <GripVertical className='h-4 w-4 text-ink-subtle' />
        </div>
      )}

      {/* Minimal Google Drive Top Header Bar */}
      <header className='flex items-center justify-between gap-2 border-b border-line bg-surface px-3 py-2'>
        <div className='flex min-w-0 items-center gap-2'>
          <button
            type='button'
            onClick={() => void closePreview()}
            className='rounded-full p-1.5 text-ink-muted hover:bg-surface-subtle hover:text-ink'
            title={t('common.close')}
            aria-label={t('common.close')}
          >
            <X className='h-4 w-4' />
          </button>

          <FileText className='h-4 w-4 shrink-0 text-primary-600 dark:text-primary-400' />

          <h2
            dir='ltr'
            className='max-w-[180px] truncate text-sm font-medium text-ink sm:max-w-xs'
            title={payload?.filename || documentPreviewTarget?.filename}
          >
            {payload?.filename || documentPreviewTarget?.filename || 'Document'}
          </h2>

          {payload && (
            <div className='flex items-center gap-1 text-[11px] text-ink-subtle'>
              {payload.revisions.length > 1 ? (
                <label className='inline-flex items-center gap-1 rounded-full border border-line bg-surface-raised px-2 py-0.5'>
                  <History className='h-3 w-3' />
                  <select
                    aria-label={t('documentReview.selectRevision', {
                      defaultValue: 'Revision history',
                    })}
                    value={payload.revision.id}
                    disabled={submitting || officeHasDraft}
                    onChange={e => void loadDocumentAndThreads(e.target.value)}
                    className='bg-transparent text-[11px] text-ink focus:outline-hidden'
                  >
                    {payload.revisions.map(rev => (
                      <option key={rev.id} value={rev.id}>
                        v{rev.revisionNumber}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <span className='rounded-full bg-surface-subtle px-2 py-0.5 text-[10px]'>
                  v{payload.revision.revisionNumber}
                </span>
              )}

              {payload.revisions.length > 1 &&
                payload.revision.id !==
                  payload.revisions[payload.revisions.length - 1]?.id &&
                payload.access.canWrite &&
                !payload.access.lockBlocked && (
                  <button
                    type='button'
                    onClick={() =>
                      void handleRestoreRevision(payload.revision.id)
                    }
                    disabled={submitting}
                    className='inline-flex items-center gap-1 rounded-full bg-primary-500/12 px-2 py-0.5 text-[10px] font-medium text-primary-600 hover:bg-primary-500/20 dark:text-primary-400'
                  >
                    <RotateCcw className='h-2.5 w-2.5' />
                    {t('documentReview.restoreRevision', {
                      defaultValue: 'Restore',
                    })}
                  </button>
                )}

              {payload.access.mode === 'view' && (
                <span
                  data-testid='document-mode-badge'
                  className='inline-flex items-center gap-1 rounded-full bg-amber-500/12 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300'
                >
                  <Eye className='h-2.5 w-2.5' />
                  {t('documentReview.mode.viewOnly', {
                    defaultValue: 'View only',
                  })}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Google Drive Centered Pill Actions */}
        <div className='flex items-center gap-1 rounded-full border border-line bg-surface-raised px-2 py-1 shadow-xs'>
          <button
            type='button'
            onClick={() => void handleDownloadOriginal()}
            disabled={!payload}
            className='rounded-full p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink disabled:opacity-40'
            title={t('documentReview.downloadOriginal', {
              defaultValue: 'Download original',
            })}
            aria-label={t('documentReview.downloadOriginal', {
              defaultValue: 'Download original',
            })}
          >
            <Download className='h-3.5 w-3.5' />
          </button>

          <button
            type='button'
            onClick={toggleDocumentPreviewFullscreen}
            className='rounded-full p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink'
            title={
              documentPreviewFullscreen
                ? t('documentReview.exitFullscreen', {
                    defaultValue: 'Exit fullscreen',
                  })
                : t('documentReview.fullscreen', { defaultValue: 'Fullscreen' })
            }
            aria-label={
              documentPreviewFullscreen
                ? t('documentReview.exitFullscreen', {
                    defaultValue: 'Exit fullscreen',
                  })
                : t('documentReview.fullscreen', { defaultValue: 'Fullscreen' })
            }
          >
            {documentPreviewFullscreen ? (
              <Minimize2 className='h-3.5 w-3.5' />
            ) : (
              <Maximize2 className='h-3.5 w-3.5' />
            )}
          </button>

          <div className='mx-0.5 h-3.5 w-px bg-line' />

          <button
            type='button'
            onClick={() =>
              setZoom(z => Math.max(0.5, Number((z - 0.1).toFixed(2))))
            }
            className='rounded-full p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink'
            title={t('documentReview.zoomOut', { defaultValue: 'Zoom out' })}
            aria-label={t('documentReview.zoomOut', {
              defaultValue: 'Zoom out',
            })}
          >
            <ZoomOut className='h-3.5 w-3.5' />
          </button>
          <span className='min-w-[38px] text-center text-[11px] font-medium text-ink'>
            {Math.round(zoom * 100)}%
          </span>
          <button
            type='button'
            onClick={() =>
              setZoom(z => Math.min(3, Number((z + 0.1).toFixed(2))))
            }
            className='rounded-full p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink'
            title={t('documentReview.zoomIn', { defaultValue: 'Zoom in' })}
            aria-label={t('documentReview.zoomIn', { defaultValue: 'Zoom in' })}
          >
            <ZoomIn className='h-3.5 w-3.5' />
          </button>

          <div className='mx-0.5 h-3.5 w-px bg-line' />

          <button
            type='button'
            disabled={
              !selectedAnchor || anchorOffsetY === null || officeHasDraft
            }
            onClick={() => {
              if (!selectedAnchor) {
                toast(
                  t('documentReview.comments.noAnchorSelected', {
                    defaultValue: 'Select text, cells, or a region first',
                  })
                );
                return;
              }
              setComposerOpen(true);
            }}
            className='inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium text-ink hover:bg-surface-subtle disabled:opacity-40'
            title={t('documentReview.drive.addComment', {
              defaultValue: 'Comment',
            })}
          >
            <MessageSquarePlus className='h-3.5 w-3.5' />
            <span className='hidden sm:inline'>
              {t('documentReview.comments.addComment', {
                defaultValue: 'Comment',
              })}
            </span>
          </button>

          {payload?.access.canWrite && (
            <button
              type='button'
              onClick={() => void handleToggleLock()}
              disabled={submitting || payload.access.lockBlocked}
              className='rounded-full p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink disabled:opacity-40'
              title={
                payload.access.isLocked
                  ? t('documentReview.unlockFile', {
                      defaultValue: 'Unlock file',
                    })
                  : t('documentReview.lockFile', { defaultValue: 'Lock file' })
              }
              aria-label={
                payload.access.isLocked
                  ? t('documentReview.unlockFile', {
                      defaultValue: 'Unlock file',
                    })
                  : t('documentReview.lockFile', { defaultValue: 'Lock file' })
              }
            >
              {payload.access.isLocked ? (
                <Lock className='h-3.5 w-3.5 text-amber-600' />
              ) : (
                <Unlock className='h-3.5 w-3.5' />
              )}
            </button>
          )}

          <button
            type='button'
            data-testid='toggle-resolved-threads'
            onClick={() => setIncludeResolved(v => !v)}
            className={cn(
              'rounded-full p-1 transition-colors',
              includeResolved
                ? 'bg-primary-500/15 text-primary-600 dark:text-primary-400'
                : 'text-ink-muted hover:bg-surface-subtle hover:text-ink'
            )}
            title={
              includeResolved
                ? t('documentReview.comments.hideResolved', {
                    defaultValue: 'Hide resolved',
                  })
                : t('documentReview.comments.showResolved', {
                    defaultValue: 'Show resolved',
                  })
            }
            aria-label={
              includeResolved
                ? t('documentReview.comments.hideResolved', {
                    defaultValue: 'Hide resolved',
                  })
                : t('documentReview.comments.showResolved', {
                    defaultValue: 'Show resolved',
                  })
            }
          >
            <History className='h-3.5 w-3.5' />
          </button>
        </div>
      </header>

      {/* Banners only when restricted or errored */}
      {payload?.access.permissionReason && (
        <div
          role='status'
          data-testid='document-permission-banner'
          className='flex items-center gap-2 border-b border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-900 dark:text-amber-200'
        >
          <AlertTriangle className='h-3.5 w-3.5 shrink-0' />
          <span>{payload.access.permissionReason}</span>
        </div>
      )}

      {payload?.conversionError && (
        <div
          role='alert'
          data-testid='document-conversion-error-banner'
          className='flex items-center justify-between gap-2 border-b border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-800 dark:text-red-200'
        >
          <div className='flex items-center gap-2'>
            <FileWarning className='h-4 w-4 shrink-0' />
            <span>{payload.conversionError}</span>
          </div>
          <button
            type='button'
            onClick={() => void handleDownloadOriginal()}
            className='shrink-0 rounded-full border border-red-500/40 bg-surface px-2.5 py-0.5 text-[11px] font-medium hover:bg-surface-subtle'
          >
            {t('documentReview.downloadOriginal', {
              defaultValue: 'Download original',
            })}
          </button>
        </div>
      )}

      {/* Drive Viewport + Margin Floating Comments */}
      <div className='flex min-h-0 flex-1 flex-col lg:flex-row'>
        <div
          ref={canvasContainerRef}
          className='relative min-h-0 min-w-0 flex-1 overflow-hidden'
        >
          {isDraft ? (
            <div
              ref={draftViewport}
              data-testid='document-stream-draft'
              onScroll={event => {
                const el = event.currentTarget;
                followDraft.current =
                  el.scrollHeight - el.clientHeight - el.scrollTop < 24;
              }}
              className='h-full overflow-auto px-5 py-4'
            >
              <div
                role='status'
                className='mb-4 flex items-center gap-2 text-xs text-ink-muted'
              >
                <Loader2
                  aria-hidden='true'
                  className='h-4 w-4 motion-safe:animate-spin'
                />
                {t('gallery.generating')}
              </div>
              {/\.(docx|pdf|xlsx|md)$/i.test(
                documentPreviewTarget?.filename ?? ''
              ) ? (
                <MessageContent content={draft ?? ''} isStreaming />
              ) : (
                <pre
                  className='whitespace-pre-wrap break-words text-sm text-ink'
                  dir='auto'
                >
                  {draft}
                </pre>
              )}
            </div>
          ) : loading && !payload ? (
            <div className='flex h-full items-center justify-center text-xs text-ink-muted'>
              <Loader2 className='me-2 h-4 w-4 animate-spin' />
              {t('common.loading', { defaultValue: 'Loading...' })}
            </div>
          ) : loadError ? (
            <div className='p-6 text-xs text-red-700 dark:text-red-300'>
              {loadError}
            </div>
          ) : payload ? (
            <>
              {payload.format === 'docx' && payload.docx && (
                <DocxPreviewRenderer
                  preview={payload.docx}
                  zoom={zoom}
                  selectedAnchor={selectedAnchor}
                  threads={threads}
                  activeThreadId={activeThreadId}
                  drafts={officeDrafts}
                  onEditText={
                    canEditOffice
                      ? (block: DocxBlockPreview, value) =>
                          queueOfficeEdit(block.id, block.text, value)
                      : undefined
                  }
                  onSelectAnchor={handleSelectAnchor}
                  onSelectThread={id => {
                    const found = threads.find(th => th.id === id);
                    if (found) handleSelectThread(found);
                  }}
                />
              )}

              {payload.format === 'xlsx' && payload.xlsx && (
                <XlsxPreviewRenderer
                  preview={payload.xlsx}
                  activeSheetName={activeSheetName}
                  onSelectSheetName={setActiveSheetName}
                  selectedAnchor={selectedAnchor}
                  threads={threads}
                  getCellDraft={(sheetName, cell) =>
                    officeDrafts[JSON.stringify([sheetName, cell])]
                  }
                  onEditCell={
                    canEditOffice
                      ? (sheetName, cell, original, value) =>
                          queueOfficeEdit(
                            JSON.stringify([sheetName, cell]),
                            original,
                            value
                          )
                      : undefined
                  }
                  structureBusy={officeHasDraft || submitting}
                  cellsReadOnly={submitting}
                  onStructureEdit={
                    canEditOffice
                      ? (sheetName, cell, axis, action) => {
                          void persistOfficeEdit({
                            kind: 'xlsx_structure',
                            baseRevisionId: payload.revision.id,
                            value: '',
                            sheetName,
                            cell,
                            axis,
                            action,
                          });
                        }
                      : undefined
                  }
                  onSelectAnchor={handleSelectAnchor}
                />
              )}

              {payload.format === 'pptx' && payload.pptx && (
                <PptxPreviewRenderer
                  preview={payload.pptx}
                  activeSlideIndex={activeSlideIndex}
                  onSelectSlideIndex={setActiveSlideIndex}
                  zoom={zoom}
                  selectedAnchor={selectedAnchor}
                  threads={threads}
                  onSelectAnchor={handleSelectAnchor}
                />
              )}

              {payload.format === 'pdf' && payload.pdf && (
                <PdfPreviewRenderer
                  fileId={payload.fileId}
                  revisionId={payload.revision.id}
                  preview={payload.pdf}
                  activePage={activePage}
                  onSelectPage={setActivePage}
                  zoom={zoom}
                  selectedAnchor={selectedAnchor}
                  onSelectAnchor={handleSelectAnchor}
                  onClearAnchor={clearPdfDraft}
                />
              )}

              {payload.format === 'image' && (
                <ImagePreviewRenderer
                  fileId={payload.fileId}
                  revisionId={payload.revision.id}
                  filename={payload.filename}
                  zoom={zoom}
                  onChangeZoom={setZoom}
                  selectedAnchor={selectedAnchor}
                  editIntent={editIntent}
                  onChangeEditIntent={setEditIntent}
                  threads={threads}
                  activeThreadId={activeThreadId}
                  onSelectAnchor={handleSelectAnchor}
                  onSelectThread={id => {
                    const found = threads.find(th => th.id === id);
                    if (found) handleSelectThread(found);
                  }}
                />
              )}

              {(payload.format === 'markdown' ||
                payload.format === 'html' ||
                payload.format === 'text') &&
                (payload.markdown || payload.html) && (
                  <MarkdownHtmlPreviewRenderer
                    format={payload.format}
                    filename={payload.filename}
                    preview={(payload.markdown ?? payload.html)!}
                    zoom={zoom}
                    selectedAnchor={selectedAnchor}
                    threads={threads}
                    onSelectAnchor={handleSelectAnchor}
                  />
                )}

              {/* Floating Google Drive "+ Add a comment" button on selection */}
              {selectedAnchor &&
                anchorOffsetY !== null &&
                !officeHasDraft &&
                !composerOpen &&
                !reanchoringThreadId && (
                  <button
                    type='button'
                    data-testid='drive-add-comment-fab'
                    onClick={() => setComposerOpen(true)}
                    style={{ top: `${anchorOffsetY}px` }}
                    className='absolute end-4 z-30 flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-2 text-xs font-medium text-ink shadow-xl transition-transform hover:scale-105 hover:bg-surface-raised'
                    title={t('documentReview.drive.addComment', {
                      defaultValue: 'Add a comment',
                    })}
                  >
                    <MessageSquarePlus className='h-4 w-4 text-primary-600 dark:text-primary-400' />
                    <span>
                      {t('documentReview.drive.addComment', {
                        defaultValue: 'Add a comment',
                      })}
                    </span>
                  </button>
                )}
            </>
          ) : null}
        </div>

        {/* Google Drive floating comment cards column */}
        {payload && hasRightMargin && (
          <div className='h-64 shrink-0 border-t border-line bg-surface-subtle/40 lg:h-auto lg:w-80 lg:border-s lg:border-t-0'>
            <CommentThreadsPane
              fileId={payload.fileId}
              format={payload.format}
              access={payload.access}
              threads={threads}
              activeThreadId={activeThreadId}
              onSelectThread={handleSelectThread}
              composerOpen={composerOpen}
              onCancelComposer={() => setComposerOpen(false)}
              selectedAnchor={selectedAnchor}
              editIntent={editIntent}
              onChangeEditIntent={setEditIntent}
              reanchoringThreadId={reanchoringThreadId}
              onStartReanchor={setReanchoringThreadId}
              onConfirmReanchor={threadId => {
                if (!selectedAnchor) return;
                void (async () => {
                  try {
                    setSubmitting(true);
                    await documentReviewApi.reanchorThread(threadId, {
                      revisionId: payload.revision.id,
                      anchor: selectedAnchor,
                    });
                    setReanchoringThreadId(null);
                    await loadDocumentAndThreads(payload.revision.id);
                  } catch (err) {
                    toast.error(
                      err instanceof Error ? err.message : 'Re-anchor failed'
                    );
                  } finally {
                    setSubmitting(false);
                  }
                })();
              }}
              onCreateThread={handleCreateThread}
              onReplyThread={handleReplyThread}
              onResolveThread={async threadId => {
                try {
                  setSubmitting(true);
                  await documentReviewApi.resolveThread(threadId);
                  await loadDocumentAndThreads(payload.revision.id);
                } catch (err) {
                  toast.error(
                    err instanceof Error
                      ? err.message
                      : 'Failed to resolve thread'
                  );
                } finally {
                  setSubmitting(false);
                }
              }}
              onReopenThread={async threadId => {
                try {
                  setSubmitting(true);
                  await documentReviewApi.reopenThread(threadId);
                  await loadDocumentAndThreads(payload.revision.id);
                } catch (err) {
                  toast.error(
                    err instanceof Error
                      ? err.message
                      : 'Failed to reopen thread'
                  );
                } finally {
                  setSubmitting(false);
                }
              }}
              onRestoreRevision={handleRestoreRevision}
              submitting={submitting}
            />
          </div>
        )}
      </div>

      {pendingRemoteConsent && (
        <div
          className='fixed inset-0 z-[90] flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs'
          onClick={() => void handleRemoteConsentDecision('cancel')}
        >
          <div
            role='dialog'
            aria-modal='true'
            aria-labelledby='remote-consent-dialog-title'
            data-testid='remote-provider-consent-dialog'
            onClick={e => e.stopPropagation()}
            className='w-full max-w-md rounded-2xl border border-line bg-surface p-5 shadow-2xl'
          >
            <div className='flex items-start gap-3'>
              <div className='flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400'>
                <AlertTriangle className='h-5 w-5' />
              </div>
              <div className='min-w-0 flex-1'>
                <h2
                  id='remote-consent-dialog-title'
                  className='text-sm font-semibold text-ink'
                >
                  {t('documentReview.remoteConsentDialog.title', {
                    defaultValue: 'Send document excerpt to external provider?',
                  })}
                </h2>
                <p className='mt-1.5 text-xs leading-relaxed text-ink-muted'>
                  {t('documentReview.remoteConsentDialog.description', {
                    provider: pendingRemoteConsent.providerLabel,
                    defaultValue:
                      'Posting this comment with AI will send the selected excerpt and comment to external provider {{provider}}. Allow for this action?',
                  })}
                </p>
              </div>
            </div>

            <div className='mt-5 flex flex-wrap items-center justify-end gap-2'>
              <button
                type='button'
                data-testid='remote-consent-cancel'
                onClick={() => void handleRemoteConsentDecision('cancel')}
                className='rounded-full border border-line px-3.5 py-1.5 text-xs font-medium text-ink-muted hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500'
              >
                {t('common.cancel', { defaultValue: 'Cancel' })}
              </button>
              <button
                type='button'
                data-testid='remote-consent-post-without-ai'
                onClick={() => void handleRemoteConsentDecision('without_ai')}
                className='rounded-full border border-line bg-surface-subtle px-3.5 py-1.5 text-xs font-medium text-ink hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500'
              >
                {t('documentReview.remoteConsentDialog.postWithoutAi', {
                  defaultValue: 'Post without AI',
                })}
              </button>
              <button
                type='button'
                data-testid='remote-consent-confirm'
                autoFocus
                onClick={() => void handleRemoteConsentDecision('confirm')}
                className='rounded-full bg-primary-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-primary-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-500'
              >
                {t('documentReview.remoteConsentDialog.confirm', {
                  defaultValue: 'Allow & send to AI',
                })}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );

  return createPortal(panelNode, document.body);
};
