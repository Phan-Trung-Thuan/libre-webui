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
import { useTranslation } from 'react-i18next';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import 'pdfjs-dist/web/pdf_viewer.css';
import {
  ChevronLeft,
  ChevronRight,
  FileScan,
  Loader2,
  MousePointerClick,
  ScanText,
  Square,
} from 'lucide-react';
import type {
  DocumentAnchor,
  PdfPageMetaPreview,
  NormalizedRect,
  PdfStructuredPreview,
} from '@/types/documentReview';
import { documentReviewApi } from '@/utils/api';
import {
  buildRectFragmentSelector,
  parseW3CSelector,
} from '@/utils/documentReview';
import { cn } from '@/utils';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface PdfPreviewRendererProps {
  fileId: string;
  revisionId: string;
  preview: PdfStructuredPreview;
  activePage: number;
  onSelectPage: (page: number) => void;
  zoom: number;
  selectedAnchor: DocumentAnchor | null;
  onClearAnchor: () => void;
  onSelectAnchor: (anchor: DocumentAnchor, clientY?: number) => void;
}

const PdfPage = ({
  pdfDoc,
  preview,
  meta,
  scale,
  drawMode,
  selectedAnchor,
  onSelectAnchor,
  onClearAnchor,
}: Pick<
  PdfPreviewRendererProps,
  'preview' | 'selectedAnchor' | 'onSelectAnchor' | 'onClearAnchor'
> & {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  meta: PdfPageMetaPreview;
  scale: number;
  drawMode: 'text' | 'region';
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [nearViewport, setNearViewport] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [drawingRect, setDrawingRect] = useState<NormalizedRect | null>(null);
  const [actualSize, setActualSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const dragOriginRef = useRef<{ x: number; y: number } | null>(null);
  const safePage = meta.pageNumber;

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        setNearViewport(Boolean(entry?.isIntersecting));
      },
      {
        root: stage.closest('[data-testid="pdf-scroll-area"]'),
        rootMargin: '650px 0px',
      }
    );
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const textLayerContainer = textLayerRef.current;
    if (!pdfDoc || !canvas || !nearViewport) return;

    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    let textLayer: pdfjsLib.TextLayer | null = null;

    const renderPage = async () => {
      try {
        const page = await pdfDoc.getPage(safePage);
        if (cancelled) return;

        const dpr = window.devicePixelRatio || 1;
        const viewport = page.getViewport({ scale });
        const pixelViewport = page.getViewport({ scale: scale * dpr });
        const unscaled = page.getViewport({ scale: 1 });
        const width = Math.round(unscaled.width);
        const height = Math.round(unscaled.height);
        setActualSize(size =>
          size?.width === width && size.height === height
            ? size
            : { width, height }
        );

        canvas.width = Math.floor(pixelViewport.width);
        canvas.height = Math.floor(pixelViewport.height);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        renderTask = page.render({
          canvas,
          canvasContext: ctx,
          viewport: pixelViewport,
        });
        await renderTask.promise;
        if (cancelled) return;

        if (textLayerContainer) {
          textLayerContainer.innerHTML = '';
          pdfjsLib.setLayerDimensions(textLayerContainer, viewport);
          textLayerContainer.style.width = `${viewport.width}px`;
          textLayerContainer.style.height = `${viewport.height}px`;
          textLayerContainer.style.setProperty(
            '--scale-factor',
            String(viewport.scale)
          );
          textLayerContainer.style.setProperty('--user-unit', '1');
          textLayerContainer.style.setProperty(
            '--total-scale-factor',
            String(viewport.scale)
          );
          textLayerContainer.style.setProperty('--scale-round-x', '1px');
          textLayerContainer.style.setProperty('--scale-round-y', '1px');
          if (preview.hasTextLayer) {
            const textContent = await page.getTextContent();
            if (cancelled) return;
            textLayer = new pdfjsLib.TextLayer({
              textContentSource: textContent,
              container: textLayerContainer,
              viewport,
            });
            await textLayer.render();
          }
        }
      } catch (err) {
        if (
          !cancelled &&
          err instanceof Error &&
          err.name !== 'RenderingCancelledException'
        ) {
          setRenderError(err.message);
        }
      }
    };

    void renderPage();

    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayer?.cancel();
      textLayerContainer?.replaceChildren();
    };
  }, [pdfDoc, nearViewport, safePage, scale, preview.hasTextLayer]);

  const toNormalizedCoords = (clientX: number, clientY: number) => {
    const el = stageRef.current;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    const x = Math.max(
      0,
      Math.min(1, (clientX - rect.left) / Math.max(rect.width, 1))
    );
    const y = Math.max(
      0,
      Math.min(1, (clientY - rect.top) / Math.max(rect.height, 1))
    );
    return { x, y };
  };

  const handleStageMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (drawMode !== 'region') return;
    const pt = toNormalizedCoords(e.clientX, e.clientY);
    dragOriginRef.current = pt;
    setDrawingRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
  };

  const handleStageMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (drawMode !== 'region' || !dragOriginRef.current) return;
    const pt = toNormalizedCoords(e.clientX, e.clientY);
    const ox = dragOriginRef.current.x;
    const oy = dragOriginRef.current.y;
    setDrawingRect({
      x: Math.min(ox, pt.x),
      y: Math.min(oy, pt.y),
      w: Math.abs(pt.x - ox),
      h: Math.abs(pt.y - oy),
    });
  };

  const handleStageMouseUp = (e: React.MouseEvent<HTMLDivElement>) => {
    if (drawMode === 'region') {
      if (drawingRect && drawingRect.w > 0.015 && drawingRect.h > 0.015) {
        onSelectAnchor(
          {
            kind: 'pdf_region',
            page: safePage,
            rect: drawingRect,
            w3cSelector: buildRectFragmentSelector(drawingRect),
            label: `Page ${safePage} region`,
          },
          e.clientY
        );
      } else {
        onClearAnchor();
      }
      dragOriginRef.current = null;
      setDrawingRect(null);
      return;
    }

    const nativeSel = window.getSelection();
    const sel = nativeSel?.toString().trim() ?? '';
    if (
      sel &&
      nativeSel?.anchorNode &&
      nativeSel.focusNode &&
      textLayerRef.current?.contains(nativeSel.anchorNode) &&
      textLayerRef.current.contains(nativeSel.focusNode)
    ) {
      let measuredY = e.clientY;
      let unionRect: NormalizedRect | undefined;
      let normalizedRects: NormalizedRect[] | undefined;
      if (nativeSel && nativeSel.rangeCount > 0) {
        const range = nativeSel.getRangeAt(0);
        const selRect = range.getBoundingClientRect();
        if (selRect && selRect.height >= 0) {
          measuredY = selRect.top;
        }
        const stageRect = stageRef.current?.getBoundingClientRect();
        if (stageRect && stageRect.width > 0 && stageRect.height > 0) {
          const pieces = Array.from(range.getClientRects())
            .filter(r => r.width > 1 && r.height > 1)
            .map(r => {
              const x0 = Math.max(
                0,
                Math.min(1, (r.left - stageRect.left) / stageRect.width)
              );
              const y0 = Math.max(
                0,
                Math.min(1, (r.top - stageRect.top) / stageRect.height)
              );
              const x1 = Math.max(
                0,
                Math.min(1, (r.right - stageRect.left) / stageRect.width)
              );
              const y1 = Math.max(
                0,
                Math.min(1, (r.bottom - stageRect.top) / stageRect.height)
              );
              return {
                x: x0,
                y: y0,
                w: Math.max(0.005, x1 - x0),
                h: Math.max(0.005, y1 - y0),
              };
            });
          if (pieces.length > 0) {
            normalizedRects = pieces;
            const minX = Math.min(...pieces.map(r => r.x));
            const minY = Math.min(...pieces.map(r => r.y));
            const maxX = Math.max(...pieces.map(r => r.x + r.w));
            const maxY = Math.max(...pieces.map(r => r.y + r.h));
            unionRect = {
              x: minX,
              y: minY,
              w: Math.max(0.005, maxX - minX),
              h: Math.max(0.005, maxY - minY),
            };
          }
        }
      }
      const idx = meta.textSnippet.indexOf(sel);
      onSelectAnchor(
        {
          kind: 'pdf_text',
          page: safePage,
          quote: sel,
          ...(unionRect ? { rect: unionRect } : {}),
          ...(normalizedRects ? { rects: normalizedRects } : {}),
          prefix:
            idx > 0
              ? meta.textSnippet.slice(Math.max(0, idx - 24), idx)
              : undefined,
          suffix:
            idx >= 0
              ? meta.textSnippet.slice(idx + sel.length, idx + sel.length + 24)
              : undefined,
          label:
            sel.length > 48
              ? `Page ${safePage}: "${sel.slice(0, 48)}..."`
              : `Page ${safePage}: "${sel}"`,
        },
        measuredY
      );
    } else {
      onClearAnchor();
    }
  };

  const region =
    selectedAnchor?.kind === 'pdf_region' && selectedAnchor.page === safePage
      ? (selectedAnchor.rect ??
        parseW3CSelector(selectedAnchor.w3cSelector).rect)
      : null;
  const highlight = drawingRect ?? region;

  return (
    <div
      ref={stageRef}
      data-pdf-page={safePage}
      onMouseDown={handleStageMouseDown}
      onMouseMove={handleStageMouseMove}
      onMouseUp={handleStageMouseUp}
      onMouseLeave={() => {
        dragOriginRef.current = null;
        setDrawingRect(null);
      }}
      style={{
        width: (actualSize?.width ?? meta.width) * scale,
        height: (actualSize?.height ?? meta.height) * scale,
      }}
      className={cn(
        'relative shrink-0 overflow-hidden rounded-lg bg-white shadow-sm',
        drawMode === 'region' ? 'cursor-crosshair select-none' : 'select-text'
      )}
    >
      {nearViewport && (
        <>
          <canvas ref={canvasRef} className='block' />
          <div
            ref={textLayerRef}
            className={cn(
              'textLayer absolute inset-0',
              drawMode === 'region' && 'pointer-events-none'
            )}
          />
        </>
      )}
      {highlight && (
        <div
          data-testid='pdf-region-highlight'
          className='pointer-events-none absolute bg-blue-500/20'
          style={{
            left: `${highlight.x * 100}%`,
            top: `${highlight.y * 100}%`,
            width: `${highlight.w * 100}%`,
            height: `${highlight.h * 100}%`,
          }}
        />
      )}
      {renderError && (
        <div className='absolute inset-x-3 top-3 rounded bg-surface p-2 text-xs text-red-600'>
          {renderError}
        </div>
      )}
    </div>
  );
};

export const PdfPreviewRenderer: React.FC<PdfPreviewRendererProps> = ({
  fileId,
  revisionId,
  preview,
  activePage,
  onSelectPage,
  zoom,
  selectedAnchor,
  onClearAnchor,
  onSelectAnchor,
}) => {
  const { t } = useTranslation();
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const visiblePageRef = useRef(0);
  const navigationScrollTopRef = useRef<number | null>(null);
  const [pageDraft, setPageDraft] = useState<string | null>(null);

  const [docLoading, setDocLoading] = useState(true);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const [drawMode, setDrawMode] = useState<'text' | 'region'>(
    preview.hasTextLayer ? 'text' : 'region'
  );

  const pageCount = pdfDoc?.numPages ?? Math.max(1, preview.pageCount);
  const safePage = Math.min(Math.max(1, activePage), pageCount);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => {
      const next = Math.floor(el.clientWidth);
      if (next > 0) setContainerWidth(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;

    const loadPdf = async () => {
      try {
        setDocLoading(true);
        setPdfDoc(null);
        visiblePageRef.current = 0;
        setRenderError(null);
        const bytes = await documentReviewApi.fetchRevisionArrayBuffer(
          fileId,
          revisionId
        );
        if (cancelled) return;
        loadingTask = pdfjsLib.getDocument({
          data: new Uint8Array(bytes),
        });
        const pdfDoc = await loadingTask.promise;
        if (cancelled) {
          await pdfDoc.cleanup();
          await loadingTask.destroy();
          return;
        }
        setPdfDoc(pdfDoc);
      } catch (err) {
        if (!cancelled) {
          setRenderError(
            err instanceof Error ? err.message : 'Unable to render PDF document'
          );
        }
      } finally {
        if (!cancelled) {
          setDocLoading(false);
        }
      }
    };

    void loadPdf();

    return () => {
      cancelled = true;
      if (loadingTask) {
        void loadingTask.destroy().catch(() => undefined);
      }
    };
  }, [fileId, revisionId]);

  useEffect(() => {
    const viewport = scrollContainerRef.current;
    if (!viewport || docLoading || visiblePageRef.current === safePage) return;
    const page = viewport.querySelector<HTMLElement>(
      `[data-pdf-page="${safePage}"]`
    );
    if (!page) return;
    visiblePageRef.current = safePage;
    viewport.scrollTop = page.offsetTop;
    navigationScrollTopRef.current = viewport.scrollTop;
  }, [docLoading, safePage]);

  const handleScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const viewport = event.currentTarget;
    if (viewport.scrollTop === navigationScrollTopRef.current) return;
    navigationScrollTopRef.current = null;
    const pages = viewport.querySelectorAll<HTMLElement>('[data-pdf-page]');
    let low = 0;
    let high = pages.length - 1;
    const readingPosition =
      viewport.scrollTop + Math.min(32, viewport.clientHeight / 2);
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (pages[mid]!.offsetTop <= readingPosition) low = mid;
      else high = mid - 1;
    }
    const last =
      viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 1;
    const page = pages.length
      ? last && viewport.scrollTop > 0
        ? pages.length
        : low + 1
      : null;
    if (page === null || page === visiblePageRef.current) return;
    visiblePageRef.current = page;
    onClearAnchor();
    onSelectPage(page);
  };

  const goToPage = (page: number) => {
    const nextPage = Math.min(pageCount, Math.max(1, page));
    if (nextPage === safePage) return;
    onClearAnchor();
    onSelectPage(nextPage);
  };

  const changeMode = (mode: 'text' | 'region') => {
    if (mode === drawMode) return;
    window.getSelection()?.removeAllRanges();
    onClearAnchor();
    setDrawMode(mode);
  };

  return (
    <div className='flex h-full min-h-0 flex-col'>
      {/* Toolbar */}
      <div className='flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-raised px-3 py-1.5 text-xs'>
        <div className='flex items-center gap-1.5'>
          <button
            type='button'
            disabled={safePage <= 1}
            onClick={() => goToPage(safePage - 1)}
            className='rounded-md border border-line p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink disabled:opacity-40'
            aria-label={t('common.previous', { defaultValue: 'Previous' })}
          >
            <ChevronLeft className='h-3.5 w-3.5' />
          </button>
          <div dir='ltr' className='flex items-center gap-1 text-ink-muted'>
            <input
              data-testid='pdf-page-select'
              aria-label={t('documentReview.pageCounter', {
                current: safePage,
                total: pageCount,
              })}
              inputMode='numeric'
              value={pageDraft ?? safePage}
              size={String(pageCount).length}
              onFocus={e => e.currentTarget.select()}
              onChange={e => setPageDraft(e.target.value)}
              onBlur={e => {
                const value = e.currentTarget.value.trim();
                setPageDraft(null);
                if (/^\d+$/.test(value)) goToPage(Number(value));
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === 'Escape') {
                  e.preventDefault();
                  if (e.key === 'Escape')
                    e.currentTarget.value = String(safePage);
                  e.currentTarget.blur();
                }
              }}
              className='min-w-8 rounded-md border border-line bg-surface px-1 py-0.5 text-center text-ink focus-visible:outline-2 focus-visible:outline-primary-500'
            />
            <span aria-hidden='true'>/ {pageCount}</span>
          </div>
          <button
            type='button'
            disabled={safePage >= pageCount}
            onClick={() => goToPage(safePage + 1)}
            className='rounded-md border border-line p-1 text-ink-muted hover:bg-surface-subtle hover:text-ink disabled:opacity-40'
            aria-label={t('common.next', { defaultValue: 'Next' })}
          >
            <ChevronRight className='h-3.5 w-3.5' />
          </button>
        </div>

        <div className='flex items-center gap-1.5'>
          {preview.hasTextLayer && (
            <button
              type='button'
              onClick={() => changeMode('text')}
              className={cn(
                'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
                drawMode === 'text'
                  ? 'bg-primary-600 text-white'
                  : 'border border-line text-ink-muted hover:bg-surface-subtle hover:text-ink'
              )}
            >
              <MousePointerClick className='h-3 w-3' />
              {t('documentReview.pdf.selectText', {
                defaultValue: 'Select text',
              })}
            </button>
          )}
          <button
            type='button'
            onClick={() => changeMode('region')}
            className={cn(
              'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
              drawMode === 'region'
                ? 'bg-primary-600 text-white'
                : 'border border-line text-ink-muted hover:bg-surface-subtle hover:text-ink'
            )}
          >
            <Square className='h-3 w-3' />
            {t('documentReview.pdf.selectRegion', {
              defaultValue: 'Select region',
            })}
          </button>

          <span
            data-testid='pdf-layer-badge'
            className={cn(
              'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium',
              preview.hasTextLayer
                ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : 'border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300'
            )}
          >
            {preview.hasTextLayer ? (
              <>
                <ScanText className='h-3 w-3' />
                {t('documentReview.pdf.textLayer', {
                  defaultValue: 'Text layer',
                })}
              </>
            ) : (
              <>
                <FileScan className='h-3 w-3' />
                {t('documentReview.pdf.scannedOnly', {
                  defaultValue: 'Scanned PDF (annotation only)',
                })}
              </>
            )}
          </span>
        </div>
      </div>

      <div
        ref={scrollContainerRef}
        data-testid='pdf-scroll-area'
        onScroll={handleScroll}
        className='relative min-w-0 flex-1 overflow-auto bg-surface-subtle p-4'
      >
        {docLoading && (
          <div className='flex items-center justify-center py-12 text-xs text-ink-muted'>
            <Loader2 className='me-2 h-4 w-4 animate-spin' />
            {t('documentReview.loadingPdf', {
              defaultValue: 'Rendering PDF...',
            })}
          </div>
        )}

        {renderError && (
          <div className='mx-auto max-w-md rounded-xl border border-red-500/35 bg-red-500/10 p-4 text-xs text-red-700 dark:text-red-300'>
            {renderError}
          </div>
        )}

        {!docLoading && !renderError && pdfDoc && (
          <div className='mx-auto flex w-max min-w-full flex-col items-center gap-4'>
            {Array.from({ length: pageCount }, (_, index) => {
              const meta = preview.pages[index] ?? {
                pageNumber: index + 1,
                width: 612,
                height: 792,
                textSnippet: '',
                hasText: preview.hasTextLayer,
              };
              const fitScale =
                containerWidth > 120
                  ? Math.min(
                      1.5,
                      Math.max(
                        0.4,
                        (containerWidth - 32) / Math.max(meta.width, 1)
                      )
                    )
                  : 1.15;
              return (
                <PdfPage
                  key={meta.pageNumber}
                  pdfDoc={pdfDoc}
                  preview={preview}
                  meta={meta}
                  scale={Math.max(0.4, Math.min(fitScale * zoom, 3.5))}
                  drawMode={drawMode}
                  selectedAnchor={selectedAnchor}
                  onSelectAnchor={onSelectAnchor}
                  onClearAnchor={onClearAnchor}
                />
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
