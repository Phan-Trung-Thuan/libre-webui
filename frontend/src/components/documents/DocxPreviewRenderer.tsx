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

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Image as ImageIcon, ListTree, MessageSquare } from 'lucide-react';
import type {
  DocumentAnchor,
  DocumentCommentThreadView,
  DocxBlockPreview,
  DocxStructuredPreview,
} from '@/types/documentReview';
import { cn } from '@/utils';

interface DocxPreviewRendererProps {
  preview: DocxStructuredPreview;
  zoom: number;
  selectedAnchor: DocumentAnchor | null;
  threads: DocumentCommentThreadView[];
  activeThreadId: string | null;
  onSelectAnchor: (anchor: DocumentAnchor, clientY?: number) => void;
  onSelectThread: (threadId: string) => void;
  drafts?: Readonly<Record<string, string>>;
  onEditText?: (block: DocxBlockPreview, value: string) => void;
}

export const DocxPreviewRenderer: React.FC<DocxPreviewRendererProps> = ({
  preview,
  zoom,
  selectedAnchor,
  threads,
  activeThreadId,
  onSelectAnchor,
  onSelectThread,
  drafts,
  onEditText,
}) => {
  const { t } = useTranslation();
  const [showOutline, setShowOutline] = useState(preview.outline.length > 0);

  const threadByBlock = new Map<string, DocumentCommentThreadView[]>();
  for (const th of threads) {
    const key = th.anchor.blockId || th.anchor.objectId;
    if (!key) continue;
    const list = threadByBlock.get(key) ?? [];
    list.push(th);
    threadByBlock.set(key, list);
  }

  const handleBlockMouseUp = (block: DocxBlockPreview, clientY?: number) => {
    const nativeSel = window.getSelection();
    const sel = nativeSel?.toString().trim() ?? '';
    let measuredY = clientY;
    if (nativeSel && nativeSel.rangeCount > 0 && sel) {
      const rect = nativeSel.getRangeAt(0).getBoundingClientRect();
      if (rect && rect.height >= 0) {
        measuredY = rect.top;
      }
    }
    if (block.kind === 'object') {
      onSelectAnchor(
        {
          kind: 'docx_object',
          blockId: block.id,
          objectId: block.id,
          label: block.objectName || block.id,
          quote: block.text,
        },
        measuredY
      );
      return;
    }

    const quote =
      sel && block.text.includes(sel) ? sel : block.text.slice(0, 280);
    const startOffset =
      sel && block.text.includes(sel) ? block.text.indexOf(sel) : 0;
    const endOffset = startOffset + quote.length;
    const prefix =
      startOffset > 0
        ? block.text.slice(Math.max(0, startOffset - 24), startOffset)
        : '';
    const suffix =
      endOffset < block.text.length
        ? block.text.slice(
            endOffset,
            Math.min(block.text.length, endOffset + 24)
          )
        : '';

    onSelectAnchor(
      {
        kind: 'docx_text',
        blockId: block.id,
        quote,
        prefix,
        suffix,
        startOffset,
        endOffset,
        label:
          quote.length > 48
            ? `${block.id}: "${quote.slice(0, 48)}..."`
            : `${block.id}: "${quote}"`,
      },
      measuredY
    );
  };

  const scrollToBlock = (id: string) => {
    const el = document.getElementById(`docx-block-${id}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  return (
    <div className='flex h-full min-h-0 flex-col sm:flex-row'>
      {preview.outline.length > 0 && showOutline && (
        <aside
          aria-label={t('documentReview.outline', { defaultValue: 'Outline' })}
          className='w-full shrink-0 border-b border-line bg-surface-raised p-3 sm:w-52 sm:overflow-y-auto sm:border-b-0 sm:border-e'
        >
          <div className='mb-2 flex items-center justify-between text-xs font-medium text-ink-muted'>
            <span className='flex items-center gap-1.5'>
              <ListTree className='h-3.5 w-3.5' />
              {t('documentReview.outline', { defaultValue: 'Outline' })}
            </span>
            <button
              type='button'
              onClick={() => setShowOutline(false)}
              className='text-[11px] text-ink-subtle hover:text-ink'
            >
              {t('common.hide', { defaultValue: 'Hide' })}
            </button>
          </div>
          <ul className='space-y-1'>
            {preview.outline.map(item => (
              <li key={item.id}>
                <button
                  type='button'
                  onClick={() => scrollToBlock(item.id)}
                  style={{
                    paddingInlineStart: `${(item.level - 1) * 10 + 6}px`,
                  }}
                  className='w-full truncate rounded-md py-1 pe-2 text-start text-xs text-ink-muted hover:bg-surface-subtle hover:text-ink'
                >
                  {item.label}
                </button>
              </li>
            ))}
          </ul>
        </aside>
      )}

      <div className='min-w-0 flex-1 overflow-auto p-4 sm:p-6'>
        {preview.outline.length > 0 && !showOutline && (
          <button
            type='button'
            onClick={() => setShowOutline(true)}
            className='mb-3 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-ink-muted hover:bg-surface-subtle hover:text-ink'
          >
            <ListTree className='h-3.5 w-3.5' />
            {t('documentReview.showOutline', { defaultValue: 'Show outline' })}
          </button>
        )}

        <div
          className='mx-auto max-w-3xl rounded-2xl border border-line bg-surface p-6 shadow-xs sm:p-8'
          style={{
            fontSize: `${Math.round(14 * zoom)}px`,
            lineHeight: 1.65,
          }}
        >
          {preview.blocks.length === 0 ? (
            <p className='text-sm text-ink-muted'>
              {t('documentReview.emptyDocument', {
                defaultValue: 'This document has no readable paragraphs.',
              })}
            </p>
          ) : (
            <div className='space-y-3'>
              {preview.blocks.map(block => {
                if (
                  onEditText &&
                  (block.kind === 'paragraph' || block.kind === 'heading')
                )
                  return (
                    <div
                      key={block.id}
                      id={`docx-block-${block.id}`}
                      data-testid={`docx-block-${block.id}`}
                      className='px-3 py-2'
                    >
                      <textarea
                        aria-label={t('promptsPage.form.content')}
                        autoComplete='off'
                        dir='auto'
                        rows={1}
                        maxLength={16000}
                        value={drafts?.[block.id] ?? block.text}
                        onChange={event =>
                          onEditText(
                            block,
                            event.target.value.replace(/\t/g, '    ')
                          )
                        }
                        onSelect={event => {
                          const { selectionStart, selectionEnd, value } =
                            event.currentTarget;
                          if (
                            selectionStart === selectionEnd ||
                            !value.slice(selectionStart, selectionEnd).trim()
                          )
                            return;
                          onSelectAnchor(
                            {
                              kind: 'docx_text',
                              blockId: block.id,
                              quote: value.slice(selectionStart, selectionEnd),
                              startOffset: selectionStart,
                              endOffset: selectionEnd,
                            },
                            event.currentTarget.getBoundingClientRect().top
                          );
                        }}
                        className={cn(
                          'block w-full resize-none overflow-hidden border-0 bg-transparent p-0 text-start text-ink placeholder:text-ink-muted focus:outline-none [field-sizing:content]',
                          block.kind === 'heading' &&
                            'font-semibold tracking-tight',
                          block.kind === 'heading' &&
                            (block.level === 1
                              ? 'text-[1.4em]'
                              : block.level === 2
                                ? 'text-[1.2em]'
                                : 'text-[1.05em]')
                        )}
                      />
                    </div>
                  );
                const blockThreads = threadByBlock.get(block.id) ?? [];
                const isSelected = selectedAnchor?.blockId === block.id;
                const hasActiveThread = blockThreads.some(
                  th => th.id === activeThreadId
                );

                return (
                  <div
                    key={block.id}
                    id={`docx-block-${block.id}`}
                    data-testid={`docx-block-${block.id}`}
                    role='button'
                    tabIndex={0}
                    onClick={e => handleBlockMouseUp(block, e.clientY)}
                    onMouseUp={e => handleBlockMouseUp(block, e.clientY)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        const r = e.currentTarget.getBoundingClientRect();
                        handleBlockMouseUp(block, r.top);
                      }
                    }}
                    className={cn(
                      'group relative cursor-pointer rounded-xl border px-3 py-2 text-start transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary-500',
                      isSelected || hasActiveThread
                        ? 'border-amber-400/70 bg-amber-300/25 dark:bg-amber-400/15'
                        : blockThreads.length > 0
                          ? 'border-amber-400/40 bg-amber-300/12 dark:bg-amber-400/8'
                          : 'border-transparent hover:border-line hover:bg-surface-subtle/60'
                    )}
                  >
                    {blockThreads.length > 0 && (
                      <div className='mb-1 flex flex-wrap items-center gap-1.5'>
                        {blockThreads.map(th => (
                          <span
                            key={th.id}
                            onClick={e => {
                              e.stopPropagation();
                              onSelectThread(th.id);
                            }}
                            className='inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300'
                          >
                            <MessageSquare className='h-3 w-3' />
                            {th.status}
                          </span>
                        ))}
                      </div>
                    )}

                    {block.kind === 'heading' ? (
                      <div
                        className={cn(
                          'font-semibold tracking-tight text-ink',
                          block.level === 1
                            ? 'text-[1.4em]'
                            : block.level === 2
                              ? 'text-[1.2em]'
                              : 'text-[1.05em]'
                        )}
                      >
                        {block.text}
                      </div>
                    ) : block.kind === 'table' && block.rows ? (
                      <div className='overflow-x-auto'>
                        <table className='w-full border-collapse text-[0.9em]'>
                          <tbody>
                            {block.rows.map((row, rIdx) => (
                              <tr key={rIdx}>
                                {row.map((cell, cIdx) => (
                                  <td
                                    key={cIdx}
                                    className='border border-line px-2.5 py-1.5 text-ink'
                                  >
                                    {cell}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : block.kind === 'object' ? (
                      <div className='flex items-center gap-2 rounded-lg border border-dashed border-line bg-surface-subtle px-3 py-2 text-xs text-ink-muted'>
                        <ImageIcon className='h-4 w-4 shrink-0' />
                        <span>
                          {block.objectName || block.text || 'Embedded object'}
                        </span>
                      </div>
                    ) : (
                      <p className='whitespace-pre-wrap text-ink'>
                        {block.text}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
