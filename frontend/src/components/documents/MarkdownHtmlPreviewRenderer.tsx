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

import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Code2, Eye, ShieldCheck } from 'lucide-react';
import type {
  DocumentAnchor,
  DocumentCommentThreadView,
  DocumentPreviewFormat,
  MarkdownHtmlStructuredPreview,
} from '@/types/documentReview';
import { DOCUMENT_HTML_SANDBOX } from '@/utils/documentReview';
import { cn } from '@/utils';

interface MarkdownHtmlPreviewRendererProps {
  format: Extract<DocumentPreviewFormat, 'markdown' | 'html' | 'text'>;
  filename: string;
  preview: MarkdownHtmlStructuredPreview;
  zoom: number;
  selectedAnchor: DocumentAnchor | null;
  threads: DocumentCommentThreadView[];
  onSelectAnchor: (anchor: DocumentAnchor, clientY?: number) => void;
}

export const MarkdownHtmlPreviewRenderer: React.FC<
  MarkdownHtmlPreviewRendererProps
> = ({
  format,
  filename,
  preview,
  zoom,
  selectedAnchor,
  threads,
  onSelectAnchor,
}) => {
  const { t } = useTranslation();
  const [viewMode, setViewMode] = useState<'rendered' | 'source'>(
    format === 'text' ? 'source' : 'rendered'
  );
  const [rangeStart, setRangeStart] = useState<number | null>(null);

  const lines = useMemo(
    () => preview.content.split(/\r?\n/),
    [preview.content]
  );

  const handleSelectLine = (
    lineNo: number,
    shiftKey: boolean,
    clientY?: number
  ) => {
    const start =
      shiftKey && rangeStart !== null ? Math.min(rangeStart, lineNo) : lineNo;
    const end =
      shiftKey && rangeStart !== null ? Math.max(rangeStart, lineNo) : lineNo;
    if (!shiftKey) {
      setRangeStart(lineNo);
    }
    const quote = lines.slice(start - 1, end).join('\n');
    onSelectAnchor(
      {
        kind: format === 'html' ? 'html_range' : 'markdown_range',
        startLine: start,
        endLine: end,
        quote,
        label: start === end ? `Line ${start}` : `Lines ${start}-${end}`,
      },
      clientY
    );
  };

  return (
    <div className='flex h-full min-h-0 flex-col'>
      <div className='flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-raised px-3 py-1.5 text-xs'>
        <div className='flex items-center gap-1'>
          {format !== 'text' && (
            <button
              type='button'
              onClick={() => setViewMode('rendered')}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 font-medium transition-colors',
                viewMode === 'rendered'
                  ? 'bg-primary-600 text-white'
                  : 'text-ink-muted hover:bg-surface-subtle hover:text-ink'
              )}
            >
              <Eye className='h-3.5 w-3.5' />
              {t('documentReview.rendered', { defaultValue: 'Rendered' })}
            </button>
          )}
          <button
            type='button'
            onClick={() => setViewMode('source')}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 font-medium transition-colors',
              viewMode === 'source'
                ? 'bg-primary-600 text-white'
                : 'text-ink-muted hover:bg-surface-subtle hover:text-ink'
            )}
          >
            <Code2 className='h-3.5 w-3.5' />
            {t('documentReview.sourceLines', {
              defaultValue: 'Source lines',
            })}
          </button>
        </div>

        {format === 'html' && (
          <span
            data-testid='html-sandbox-badge'
            className='inline-flex items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300'
          >
            <ShieldCheck className='h-3.5 w-3.5' />
            {t('documentReview.htmlSandboxed', {
              defaultValue: 'Isolated HTML sandbox (scripts disabled)',
            })}
          </span>
        )}
      </div>

      {viewMode === 'rendered' && format === 'html' ? (
        <div className='min-h-0 flex-1 bg-white p-2'>
          <iframe
            data-testid='html-preview-sandbox'
            title={filename}
            srcDoc={preview.content}
            sandbox={DOCUMENT_HTML_SANDBOX}
            referrerPolicy='no-referrer'
            className='h-full w-full rounded-xl border border-line bg-white'
          />
        </div>
      ) : viewMode === 'rendered' && format === 'markdown' ? (
        <div
          className='min-h-0 flex-1 overflow-auto p-6'
          onMouseUp={e => {
            const nativeSel = window.getSelection();
            const sel = nativeSel?.toString().trim() ?? '';
            if (!sel) return;
            let measuredY = e.clientY;
            if (nativeSel && nativeSel.rangeCount > 0) {
              const r = nativeSel.getRangeAt(0).getBoundingClientRect();
              if (r && r.height >= 0) measuredY = r.top;
            }
            const idx = lines.findIndex(l => l.includes(sel.split('\n')[0]!));
            const lineNo = idx >= 0 ? idx + 1 : 1;
            onSelectAnchor(
              {
                kind: 'markdown_range',
                startLine: lineNo,
                endLine: lineNo + Math.max(0, sel.split('\n').length - 1),
                quote: sel,
                label:
                  sel.length > 48
                    ? `Markdown: "${sel.slice(0, 48)}..."`
                    : `Markdown: "${sel}"`,
              },
              measuredY
            );
          }}
        >
          <div
            className='prose prose-sm mx-auto max-w-3xl dark:prose-invert'
            style={{ fontSize: `${Math.round(14 * zoom)}px` }}
          >
            <ReactMarkdown remarkPlugins={[remarkGfm]}>
              {preview.content}
            </ReactMarkdown>
          </div>
        </div>
      ) : (
        <div className='min-h-0 flex-1 overflow-auto p-3 font-mono text-xs'>
          <p className='mb-2 text-[11px] text-ink-subtle'>
            {t('documentReview.selectLineHint', {
              defaultValue:
                'Click any line (or Shift-click a second line) to anchor a comment or @AI edit.',
            })}
          </p>
          <div className='rounded-xl border border-line bg-surface'>
            {lines.map((lineText, idx) => {
              const lineNo = idx + 1;
              const isSelected =
                selectedAnchor?.startLine !== undefined &&
                lineNo >= selectedAnchor.startLine &&
                lineNo <= (selectedAnchor.endLine ?? selectedAnchor.startLine);
              const hasThread = threads.some(
                th =>
                  th.anchor.startLine !== undefined &&
                  lineNo >= th.anchor.startLine &&
                  lineNo <= (th.anchor.endLine ?? th.anchor.startLine)
              );

              return (
                <button
                  key={lineNo}
                  type='button'
                  onClick={e => handleSelectLine(lineNo, e.shiftKey, e.clientY)}
                  className={cn(
                    'flex w-full items-start gap-3 border-b border-line/50 px-3 py-1 text-start last:border-b-0 transition-colors',
                    isSelected
                      ? 'bg-primary-500/15 text-ink'
                      : hasThread
                        ? 'bg-amber-500/10 text-ink'
                        : 'hover:bg-surface-subtle/60 text-ink'
                  )}
                >
                  <span className='w-8 shrink-0 select-none text-end text-[11px] text-ink-subtle'>
                    {lineNo}
                  </span>
                  <span
                    dir='ltr'
                    className='min-w-0 flex-1 whitespace-pre-wrap'
                  >
                    {lineText || ' '}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
