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

import React from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight, Layers } from 'lucide-react';
import type {
  DocumentAnchor,
  DocumentCommentThreadView,
  PptxStructuredPreview,
} from '@/types/documentReview';
import { cn } from '@/utils';

interface PptxPreviewRendererProps {
  preview: PptxStructuredPreview;
  activeSlideIndex: number;
  onSelectSlideIndex: (slideIndex: number) => void;
  zoom: number;
  selectedAnchor: DocumentAnchor | null;
  threads: DocumentCommentThreadView[];
  onSelectAnchor: (anchor: DocumentAnchor, clientY?: number) => void;
}

export const PptxPreviewRenderer: React.FC<PptxPreviewRendererProps> = ({
  preview,
  activeSlideIndex,
  onSelectSlideIndex,
  zoom,
  selectedAnchor,
  threads,
  onSelectAnchor,
}) => {
  const { t } = useTranslation();
  const slides = preview.slides;
  const activeSlide =
    slides.find(s => s.slideIndex === activeSlideIndex) ?? slides[0];

  if (!activeSlide) {
    return (
      <div className='p-6 text-sm text-ink-muted'>
        {t('documentReview.emptyDeck', { defaultValue: 'No slides found.' })}
      </div>
    );
  }

  return (
    <div className='flex h-full min-h-0 flex-col'>
      {/* Slide nav header */}
      <div className='flex items-center justify-between border-b border-line bg-surface-raised px-3 py-1.5 text-xs'>
        <div className='flex items-center gap-2'>
          <Layers className='h-3.5 w-3.5 text-ink-muted' />
          <span className='font-medium text-ink'>
            {t('documentReview.slideCounter', {
              current: activeSlide.slideIndex,
              total: slides.length,
              defaultValue: 'Slide {{current}} of {{total}}',
            })}
          </span>
        </div>
        <div className='flex items-center gap-1'>
          <button
            type='button'
            disabled={activeSlide.slideIndex <= 1}
            onClick={() => onSelectSlideIndex(activeSlide.slideIndex - 1)}
            className='rounded-md border border-line p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink disabled:opacity-40'
            aria-label={t('common.previous', { defaultValue: 'Previous' })}
          >
            <ChevronLeft className='h-3.5 w-3.5' />
          </button>
          <button
            type='button'
            disabled={activeSlide.slideIndex >= slides.length}
            onClick={() => onSelectSlideIndex(activeSlide.slideIndex + 1)}
            className='rounded-md border border-line p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink disabled:opacity-40'
            aria-label={t('common.next', { defaultValue: 'Next' })}
          >
            <ChevronRight className='h-3.5 w-3.5' />
          </button>
        </div>
      </div>

      <div className='flex min-h-0 flex-1 flex-col sm:flex-row'>
        {/* Thumbnail strip */}
        <div className='flex shrink-0 gap-2 overflow-x-auto border-b border-line bg-surface-raised p-2 sm:w-44 sm:flex-col sm:overflow-y-auto sm:border-b-0 sm:border-e'>
          {slides.map(slide => (
            <button
              key={slide.slideIndex}
              type='button'
              onClick={() => onSelectSlideIndex(slide.slideIndex)}
              className={cn(
                'min-w-[120px] shrink-0 rounded-lg border p-2 text-start text-xs transition-colors sm:min-w-0',
                slide.slideIndex === activeSlide.slideIndex
                  ? 'border-primary-500 bg-primary-500/10 text-ink'
                  : 'border-line bg-surface text-ink-muted hover:bg-surface-subtle'
              )}
            >
              <div className='text-[10px] font-semibold text-ink-subtle'>
                #{slide.slideIndex}
              </div>
              <div className='mt-0.5 truncate font-medium text-ink'>
                {slide.title}
              </div>
            </button>
          ))}
        </div>

        {/* Slide canvas */}
        <div className='min-w-0 flex-1 overflow-auto p-4 sm:p-6'>
          <div
            className='mx-auto max-w-3xl rounded-2xl border border-line bg-surface p-6 shadow-xs'
            style={{ fontSize: `${Math.round(14 * zoom)}px` }}
          >
            <h3 className='mb-4 border-b border-line pb-2 text-base font-semibold text-ink'>
              {activeSlide.title}
            </h3>
            <div className='space-y-3'>
              {activeSlide.shapes.map(shape => {
                const isSelected =
                  selectedAnchor?.kind === 'pptx_shape' &&
                  selectedAnchor.shapeId === shape.shapeId &&
                  selectedAnchor.slideIndex === activeSlide.slideIndex;
                const hasThread = threads.some(
                  th =>
                    th.anchor.kind === 'pptx_shape' &&
                    th.anchor.slideIndex === activeSlide.slideIndex &&
                    th.anchor.shapeId === shape.shapeId
                );

                return (
                  <button
                    key={shape.shapeId}
                    type='button'
                    onClick={e =>
                      onSelectAnchor(
                        {
                          kind: 'pptx_shape',
                          slideIndex: activeSlide.slideIndex,
                          shapeId: shape.shapeId,
                          quote: shape.text,
                          label: `Slide ${activeSlide.slideIndex} · ${shape.name}`,
                        },
                        e.clientY
                      )
                    }
                    className={cn(
                      'w-full rounded-xl border p-3 text-start transition-colors',
                      isSelected
                        ? 'border-primary-500 bg-primary-500/10'
                        : hasThread
                          ? 'border-amber-500/40 bg-amber-500/5'
                          : 'border-line hover:bg-surface-subtle/70'
                    )}
                  >
                    <div className='mb-1 text-[11px] font-medium text-ink-subtle'>
                      {shape.name}
                    </div>
                    <div className='whitespace-pre-wrap text-ink'>
                      {shape.text}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
