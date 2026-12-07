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
import {
  Check,
  Hand,
  Hexagon,
  Loader2,
  Paintbrush,
  RotateCcw,
  Square,
  StickyNote,
} from 'lucide-react';
import type {
  DocumentAnchor,
  DocumentCommentThreadView,
  DocumentEditIntent,
  NormalizedRect,
} from '@/types/documentReview';
import { documentReviewApi } from '@/utils/api';
import {
  buildImagePolygonAnchor,
  buildImageRectAnchor,
  parseW3CSelector,
} from '@/utils/documentReview';
import { cn } from '@/utils';

interface ImagePreviewRendererProps {
  fileId: string;
  revisionId: string;
  filename: string;
  zoom: number;
  onChangeZoom: (next: number) => void;
  selectedAnchor: DocumentAnchor | null;
  editIntent: DocumentEditIntent;
  onChangeEditIntent: (intent: DocumentEditIntent) => void;
  threads: DocumentCommentThreadView[];
  activeThreadId: string | null;
  onSelectAnchor: (anchor: DocumentAnchor, clientY?: number) => void;
  onSelectThread: (threadId: string) => void;
}

type ImageTool = 'pan' | 'rect' | 'polygon';

export const ImagePreviewRenderer: React.FC<ImagePreviewRendererProps> = ({
  fileId,
  revisionId,
  filename,
  zoom,
  onChangeZoom,
  selectedAnchor,
  editIntent,
  onChangeEditIntent,
  threads,
  activeThreadId,
  onSelectAnchor,
  onSelectThread,
}) => {
  const { t } = useTranslation();
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tool, setTool] = useState<ImageTool>('rect');
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [draftRect, setDraftRect] = useState<NormalizedRect | null>(null);
  const [polygonPts, setPolygonPts] = useState<Array<[number, number]>>([]);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const rectStartRef = useRef<{ x: number; y: number } | null>(null);
  const panStartRef = useRef<{
    clientX: number;
    clientY: number;
    panX: number;
    panY: number;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    let createdUrl: string | null = null;

    const load = async () => {
      try {
        setLoadError(null);
        const blob = await documentReviewApi.fetchRevisionBlob(
          fileId,
          revisionId,
          false
        );
        if (cancelled) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
      } catch (err) {
        if (!cancelled) {
          setLoadError(
            err instanceof Error ? err.message : 'Unable to load image revision'
          );
        }
      }
    };

    void load();

    return () => {
      cancelled = true;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [fileId, revisionId]);

  const toNormalized = (clientX: number, clientY: number): [number, number] => {
    const el = stageRef.current;
    if (!el) return [0, 0];
    const bounds = el.getBoundingClientRect();
    const x = Math.max(
      0,
      Math.min(1, (clientX - bounds.left) / Math.max(bounds.width, 1))
    );
    const y = Math.max(
      0,
      Math.min(1, (clientY - bounds.top) / Math.max(bounds.height, 1))
    );
    return [x, y];
  };

  const handleStageMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (tool === 'pan') {
      panStartRef.current = {
        clientX: e.clientX,
        clientY: e.clientY,
        panX: pan.x,
        panY: pan.y,
      };
      return;
    }

    if (tool === 'rect') {
      const [x, y] = toNormalized(e.clientX, e.clientY);
      rectStartRef.current = { x, y };
      setDraftRect({ x, y, w: 0, h: 0 });
    }
  };

  const handleStageMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (tool === 'pan' && panStartRef.current) {
      setPan({
        x: panStartRef.current.panX + (e.clientX - panStartRef.current.clientX),
        y: panStartRef.current.panY + (e.clientY - panStartRef.current.clientY),
      });
      return;
    }

    if (tool === 'rect' && rectStartRef.current) {
      const [x, y] = toNormalized(e.clientX, e.clientY);
      const sx = rectStartRef.current.x;
      const sy = rectStartRef.current.y;
      setDraftRect({
        x: Math.min(sx, x),
        y: Math.min(sy, y),
        w: Math.abs(x - sx),
        h: Math.abs(y - sy),
      });
    }
  };

  const finishPolygon = (pts: Array<[number, number]>, clientY?: number) => {
    if (pts.length < 3) return;
    onSelectAnchor(buildImagePolygonAnchor(pts), clientY);
    setPolygonPts([]);
  };

  const handleStageMouseUp = (e: React.MouseEvent<HTMLDivElement>) => {
    if (tool === 'pan') {
      panStartRef.current = null;
      return;
    }

    if (tool === 'rect') {
      if (draftRect && draftRect.w > 0.015 && draftRect.h > 0.015) {
        onSelectAnchor(buildImageRectAnchor(draftRect), e.clientY);
      }
      rectStartRef.current = null;
      setDraftRect(null);
    }
  };

  const handleStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (tool !== 'polygon') return;
    const pt = toNormalized(e.clientX, e.clientY);
    setPolygonPts(prev => [...prev, pt]);
  };

  const selectedShape = selectedAnchor
    ? {
        rect:
          selectedAnchor.rect ??
          parseW3CSelector(selectedAnchor.w3cSelector).rect,
        polygon:
          selectedAnchor.polygon ??
          parseW3CSelector(selectedAnchor.w3cSelector).polygon,
      }
    : null;

  return (
    <div className='flex h-full min-h-0 flex-col'>
      {/* Toolbar */}
      <div className='flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-raised px-3 py-1.5 text-xs'>
        <div className='flex flex-wrap items-center gap-1'>
          <button
            type='button'
            onClick={() => setTool('pan')}
            className={cn(
              'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
              tool === 'pan'
                ? 'bg-primary-600 text-white'
                : 'border border-line text-ink-muted hover:bg-surface-subtle hover:text-ink'
            )}
          >
            <Hand className='h-3.5 w-3.5' />
            {t('documentReview.image.pan', { defaultValue: 'Pan' })}
          </button>
          <button
            type='button'
            data-testid='image-tool-rect'
            onClick={() => setTool('rect')}
            className={cn(
              'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
              tool === 'rect'
                ? 'bg-primary-600 text-white'
                : 'border border-line text-ink-muted hover:bg-surface-subtle hover:text-ink'
            )}
          >
            <Square className='h-3.5 w-3.5' />
            {t('documentReview.image.rectangle', { defaultValue: 'Rectangle' })}
          </button>
          <button
            type='button'
            data-testid='image-tool-polygon'
            onClick={() => {
              setTool('polygon');
              setPolygonPts([]);
            }}
            className={cn(
              'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
              tool === 'polygon'
                ? 'bg-primary-600 text-white'
                : 'border border-line text-ink-muted hover:bg-surface-subtle hover:text-ink'
            )}
          >
            <Hexagon className='h-3.5 w-3.5' />
            {t('documentReview.image.polygon', { defaultValue: 'Polygon' })}
          </button>
          {tool === 'polygon' && polygonPts.length >= 3 && (
            <button
              type='button'
              onClick={e => finishPolygon(polygonPts, e.clientY)}
              className='inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-emerald-500'
            >
              <Check className='h-3 w-3' />
              {t('documentReview.image.finishPolygon', {
                defaultValue: 'Complete shape',
              })}
            </button>
          )}
          <button
            type='button'
            onClick={() => {
              setPan({ x: 0, y: 0 });
              onChangeZoom(1);
            }}
            className='inline-flex items-center gap-1 rounded-md border border-line px-2 py-1 text-[11px] text-ink-muted hover:bg-surface-subtle hover:text-ink'
            title={t('documentReview.resetView', {
              defaultValue: 'Reset view',
            })}
          >
            <RotateCcw className='h-3 w-3' />
          </button>
        </div>

        {/* Annotation vs real image content edit distinction */}
        <div className='flex items-center gap-1 rounded-lg border border-line bg-surface p-0.5'>
          <button
            type='button'
            onClick={() => onChangeEditIntent('annotate')}
            className={cn(
              'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
              editIntent === 'annotate'
                ? 'bg-primary-600 text-white'
                : 'text-ink-muted hover:text-ink'
            )}
          >
            <StickyNote className='h-3 w-3' />
            {t('documentReview.intent.annotate', {
              defaultValue: 'Annotate only',
            })}
          </button>
          <button
            type='button'
            onClick={() => onChangeEditIntent('edit_content')}
            className={cn(
              'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors',
              editIntent === 'edit_content'
                ? 'bg-primary-600 text-white'
                : 'text-ink-muted hover:text-ink'
            )}
          >
            <Paintbrush className='h-3 w-3' />
            {t('documentReview.intent.editContent', {
              defaultValue: 'Edit image pixels',
            })}
          </button>
        </div>
      </div>

      {/* Pan & Zoom viewport */}
      <div
        className={cn(
          'relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-surface-subtle p-4 select-none',
          tool === 'pan'
            ? 'cursor-grab active:cursor-grabbing'
            : 'cursor-crosshair'
        )}
        onWheel={e => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            const delta = e.deltaY < 0 ? 0.1 : -0.1;
            onChangeZoom(
              Math.max(0.25, Math.min(4, Number((zoom + delta).toFixed(2))))
            );
          }
        }}
      >
        {loadError ? (
          <div className='rounded-xl border border-red-500/35 bg-red-500/10 p-4 text-xs text-red-700 dark:text-red-300'>
            {loadError}
          </div>
        ) : !objectUrl ? (
          <div className='flex items-center gap-2 text-xs text-ink-muted'>
            <Loader2 className='h-4 w-4 animate-spin' />
            {t('common.loading', { defaultValue: 'Loading...' })}
          </div>
        ) : (
          <div
            ref={stageRef}
            onMouseDown={handleStageMouseDown}
            onMouseMove={handleStageMouseMove}
            onMouseUp={handleStageMouseUp}
            onClick={handleStageClick}
            onDoubleClick={e => finishPolygon(polygonPts, e.clientY)}
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: 'center center',
            }}
            className='relative inline-block rounded-lg border border-line bg-surface shadow-sm'
          >
            <img
              src={objectUrl}
              alt={filename}
              draggable={false}
              className='block max-h-[65vh] max-w-full rounded-lg object-contain'
            />

            {/* W3C Annotorious-compatible SVG annotation layer */}
            <svg
              viewBox='0 0 1000 1000'
              preserveAspectRatio='none'
              className='absolute inset-0 h-full w-full'
            >
              {threads.map(th => {
                const parsed = parseW3CSelector(th.anchor.w3cSelector);
                const rect = th.anchor.rect ?? parsed.rect;
                const poly = th.anchor.polygon ?? parsed.polygon;
                const active = th.id === activeThreadId;
                const stroke = active ? '#2563EB' : '#D97706';
                const fill = active
                  ? 'rgba(37, 99, 235, 0.22)'
                  : 'rgba(245, 158, 11, 0.16)';

                if (rect) {
                  return (
                    <rect
                      key={th.id}
                      x={rect.x * 1000}
                      y={rect.y * 1000}
                      width={rect.w * 1000}
                      height={rect.h * 1000}
                      fill={fill}
                      stroke={stroke}
                      strokeWidth={4}
                      className='cursor-pointer'
                      onClick={e => {
                        e.stopPropagation();
                        onSelectThread(th.id);
                      }}
                    />
                  );
                }

                if (poly && poly.length >= 3) {
                  const pts = poly
                    .map(([px, py]) => `${px * 1000},${py * 1000}`)
                    .join(' ');
                  return (
                    <polygon
                      key={th.id}
                      points={pts}
                      fill={fill}
                      stroke={stroke}
                      strokeWidth={4}
                      className='cursor-pointer'
                      onClick={e => {
                        e.stopPropagation();
                        onSelectThread(th.id);
                      }}
                    />
                  );
                }

                return null;
              })}

              {selectedShape?.rect && (
                <rect
                  x={selectedShape.rect.x * 1000}
                  y={selectedShape.rect.y * 1000}
                  width={selectedShape.rect.w * 1000}
                  height={selectedShape.rect.h * 1000}
                  fill='rgba(37, 99, 235, 0.22)'
                  stroke='#2563EB'
                  strokeWidth={5}
                  pointerEvents='none'
                />
              )}

              {selectedShape?.polygon && selectedShape.polygon.length >= 3 && (
                <polygon
                  points={selectedShape.polygon
                    .map(([px, py]) => `${px * 1000},${py * 1000}`)
                    .join(' ')}
                  fill='rgba(37, 99, 235, 0.22)'
                  stroke='#2563EB'
                  strokeWidth={5}
                  pointerEvents='none'
                />
              )}

              {draftRect && (
                <rect
                  x={draftRect.x * 1000}
                  y={draftRect.y * 1000}
                  width={draftRect.w * 1000}
                  height={draftRect.h * 1000}
                  fill='rgba(37, 99, 235, 0.2)'
                  stroke='#2563EB'
                  strokeDasharray='12 6'
                  strokeWidth={5}
                  pointerEvents='none'
                />
              )}

              {polygonPts.length > 0 && (
                <polyline
                  points={polygonPts
                    .map(([px, py]) => `${px * 1000},${py * 1000}`)
                    .join(' ')}
                  fill='none'
                  stroke='#2563EB'
                  strokeDasharray='10 6'
                  strokeWidth={5}
                  pointerEvents='none'
                />
              )}
            </svg>
          </div>
        )}
      </div>
    </div>
  );
};
