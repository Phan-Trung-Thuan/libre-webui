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

import React, { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  FileSpreadsheet,
  FileText,
  FileType2,
  Image as ImageIcon,
  Presentation,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'react-hot-toast';
import type { ChatDocumentAttachment } from '@/types';
import { useAppStore } from '@/store/appStore';
import { useChatStore } from '@/store/chatStore';
import { documentsApi } from '@/utils/api';
import { API_BASE_URL } from '@/utils/config';
import { cn } from '@/utils';
import { createLogger } from '@/utils/logger';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const logger = createLogger('components:composer-document-cards');
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
const EMPTY_DRAFTS: never[] = [];

interface FormatVisualMeta {
  extLabel: string;
  badgeClass: string;
  isPdf: boolean;
  isImage: boolean;
  icon: React.ReactNode;
}

function getFormatMeta(filename: string): FormatVisualMeta {
  const ext = filename.includes('.')
    ? filename.split('.').pop()?.toLowerCase() || ''
    : '';
  if (ext === 'pdf') {
    return {
      extLabel: 'PDF',
      badgeClass: 'bg-red-500 text-white',
      isPdf: true,
      isImage: false,
      icon: <FileText className='h-3 w-3 text-white' />,
    };
  }
  if (IMAGE_EXTS.has(ext)) {
    return {
      extLabel: ext.toUpperCase(),
      badgeClass: 'bg-purple-500 text-white',
      isPdf: false,
      isImage: true,
      icon: <ImageIcon className='h-3 w-3 text-white' />,
    };
  }
  if (ext === 'xlsx' || ext === 'csv' || ext === 'tsv') {
    return {
      extLabel: ext.toUpperCase(),
      badgeClass: 'bg-emerald-600 text-white',
      isPdf: false,
      isImage: false,
      icon: <FileSpreadsheet className='h-3 w-3 text-white' />,
    };
  }
  if (ext === 'pptx') {
    return {
      extLabel: 'PPT',
      badgeClass: 'bg-orange-500 text-white',
      isPdf: false,
      isImage: false,
      icon: <Presentation className='h-3 w-3 text-white' />,
    };
  }
  if (ext === 'docx' || ext === 'doc') {
    return {
      extLabel: 'DOC',
      badgeClass: 'bg-blue-600 text-white',
      isPdf: false,
      isImage: false,
      icon: <FileType2 className='h-3 w-3 text-white' />,
    };
  }
  return {
    extLabel: (ext || 'TXT').toUpperCase().slice(0, 4),
    badgeClass: 'bg-slate-600 text-white',
    isPdf: false,
    isImage: false,
    icon: <FileText className='h-3 w-3 text-white' />,
  };
}

const DocumentCardThumbnail: React.FC<{
  doc: ChatDocumentAttachment;
  meta: FormatVisualMeta;
}> = ({ doc, meta }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [pdfRendered, setPdfRendered] = useState(false);

  useEffect(() => {
    if (!meta.isPdf && !meta.isImage) return;
    let cancelled = false;
    let createdObjUrl: string | null = null;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;

    const loadPreview = async () => {
      try {
        const base = API_BASE_URL.replace(/\/$/, '');
        const token =
          typeof localStorage !== 'undefined'
            ? localStorage.getItem('auth-token')
            : null;
        const res = await fetch(
          `${base}/documents/${encodeURIComponent(doc.id)}/source`,
          {
            credentials: 'include',
            headers: token ? { Authorization: `Bearer ${token}` } : undefined,
          }
        );
        if (!res.ok || cancelled) return;

        if (meta.isImage) {
          const blob = await res.blob();
          if (cancelled) return;
          createdObjUrl = URL.createObjectURL(blob);
          setImageUrl(createdObjUrl);
          return;
        }

        const bytes = await res.arrayBuffer();
        if (cancelled) return;
        loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(bytes) });
        const pdfDoc = await loadingTask.promise;
        if (cancelled) {
          await pdfDoc.cleanup();
          await loadingTask.destroy();
          return;
        }
        const page = await pdfDoc.getPage(1);
        const canvas = canvasRef.current;
        if (!canvas || cancelled) {
          await pdfDoc.cleanup();
          await loadingTask.destroy();
          return;
        }
        const baseViewport = page.getViewport({ scale: 1 });
        const targetWidth = 220;
        const scale = targetWidth / Math.max(baseViewport.width, 1);
        const viewport = page.getViewport({ scale });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        const ctx = canvas.getContext('2d');
        if (ctx) {
          await page.render({
            canvas,
            canvasContext: ctx,
            viewport,
          }).promise;
          if (!cancelled) setPdfRendered(true);
        }
        await pdfDoc.cleanup();
        await loadingTask.destroy();
      } catch {
        // Fallback miniature document look stays visible
      }
    };

    void loadPreview();

    return () => {
      cancelled = true;
      if (createdObjUrl) URL.revokeObjectURL(createdObjUrl);
      if (loadingTask) void loadingTask.destroy().catch(() => undefined);
    };
  }, [doc.id, meta.isPdf, meta.isImage]);

  if (meta.isImage && imageUrl) {
    return (
      <img
        src={imageUrl}
        alt={doc.filename}
        className='h-full w-full object-cover'
      />
    );
  }

  if (meta.isPdf) {
    return (
      <div className='relative flex h-full w-full items-start justify-center overflow-hidden bg-white'>
        <canvas
          ref={canvasRef}
          className={cn(
            'h-auto w-full object-cover object-top transition-opacity',
            pdfRendered ? 'opacity-100' : 'opacity-0'
          )}
        />
        {!pdfRendered && (
          <div className='absolute inset-0 flex flex-col gap-1.5 bg-white p-2.5'>
            <div className='h-1.5 w-3/4 rounded-full bg-red-500/25' />
            <div className='h-1 w-full rounded-full bg-gray-200' />
            <div className='h-1 w-5/6 rounded-full bg-gray-200' />
            <div className='h-1 w-2/3 rounded-full bg-gray-200' />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className='flex h-full w-full flex-col justify-between bg-white p-2.5'>
      <div className='space-y-1.5'>
        <div className='h-1.5 w-2/3 rounded-full bg-gray-300' />
        <div className='h-1 w-full rounded-full bg-gray-200' />
        <div className='h-1 w-5/6 rounded-full bg-gray-200' />
        <div className='h-1 w-3/4 rounded-full bg-gray-200' />
      </div>
      <div className='text-[9px] font-semibold tracking-wider text-gray-400'>
        {meta.extLabel}
      </div>
    </div>
  );
};

interface DocumentAttachmentCardProps {
  doc: ChatDocumentAttachment;
  removable?: boolean;
  onRemove?: (event: React.MouseEvent, documentId: string) => void;
  testIdPrefix?: string;
}

/**
 * Reusable ChatGPT-style thumbnail card shared by the draft composer strip
 * (before send) and message bubbles (user attachments & AI-generated files).
 */
export const DocumentAttachmentCard: React.FC<DocumentAttachmentCardProps> = ({
  doc,
  removable = false,
  onRemove,
  testIdPrefix = 'composer-doc-card',
}) => {
  const { t } = useTranslation();
  const openDocumentPreview = useAppStore(state => state.openDocumentPreview);
  const meta = getFormatMeta(doc.filename);

  return (
    <div
      data-testid={`${testIdPrefix}-${doc.id}`}
      role='button'
      tabIndex={0}
      onClick={() =>
        openDocumentPreview({
          fileId: doc.id,
          sourceKind: 'document',
          filename: doc.filename,
        })
      }
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openDocumentPreview({
            fileId: doc.id,
            sourceKind: 'document',
            filename: doc.filename,
          });
        }
      }}
      title={t('documentReview.actions.openPreview', {
        defaultValue: 'Preview & comment',
      })}
      className='group relative flex w-32 shrink-0 cursor-pointer flex-col overflow-hidden rounded-2xl border border-black/10 bg-surface shadow-xs transition-transform hover:-translate-y-0.5 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary-500 dark:border-white/12 dark:bg-dark-200'
    >
      {removable && onRemove && (
        <button
          type='button'
          onClick={e => onRemove(e, doc.id)}
          aria-label={t('common.delete')}
          title={t('common.delete')}
          className='absolute end-1.5 top-1.5 z-10 flex h-5 w-5 items-center justify-center rounded-full bg-black/70 text-white opacity-0 transition-opacity hover:bg-black group-hover:opacity-100 focus-visible:opacity-100'
        >
          <X className='h-3 w-3' />
        </button>
      )}

      <div className='h-16 w-full overflow-hidden border-b border-black/8 dark:border-white/10'>
        <DocumentCardThumbnail doc={doc} meta={meta} />
      </div>

      <div className='flex items-center gap-1.5 bg-surface-raised px-2 py-1.5 dark:bg-dark-100'>
        <span
          className={cn(
            'inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[9px] font-bold',
            meta.badgeClass
          )}
        >
          {meta.icon}
        </span>
        <span
          dir='ltr'
          className='min-w-0 flex-1 truncate text-[11px] font-medium text-ink'
        >
          {doc.filename}
        </span>
      </div>
    </div>
  );
};

interface ComposerDocumentCardsProps {
  sessionId?: string;
  className?: string;
}

/**
 * Unsent draft attachment preview cards shown inside the composer before send.
 * Once sent, cards move onto the user message bubble and leave the composer clean.
 */
export const ComposerDocumentCards: React.FC<ComposerDocumentCardsProps> = ({
  sessionId,
  className,
}) => {
  const { t } = useTranslation();
  const sessionKey = sessionId || '__welcome__';
  const documents = useChatStore(
    state => state.draftDocumentsBySession[sessionKey] ?? EMPTY_DRAFTS
  );
  const removeDraftDocument = useChatStore(state => state.removeDraftDocument);

  const handleRemove = async (event: React.MouseEvent, documentId: string) => {
    event.stopPropagation();
    removeDraftDocument(sessionKey, documentId);
    try {
      const res = await documentsApi.deleteDocument(documentId);
      if (!res.success) throw new Error(res.error);
      window.dispatchEvent(new Event('libre:documents-updated'));
    } catch (err) {
      logger.error('Failed to remove attached document:', err);
      toast.error(t('settings.documents.library.deleteFailed'));
    }
  };

  if (documents.length === 0) return null;

  return (
    <div
      data-testid='composer-document-cards'
      className={cn('mb-2 flex flex-wrap gap-2 px-1', className)}
    >
      {documents.map(doc => (
        <DocumentAttachmentCard
          key={doc.id}
          doc={doc}
          removable
          onRemove={(e, id) => void handleRemove(e, id)}
          testIdPrefix='composer-doc-card'
        />
      ))}
    </div>
  );
};
