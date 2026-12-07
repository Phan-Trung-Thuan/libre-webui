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

import type {
  DocumentAnchor,
  DocumentCommentThreadStatus,
  NormalizedRect,
  W3CSelector,
  XlsxSheetPreview,
} from '@/types/documentReview';

/**
 * Strict sandbox token list for HTML previews (no scripts, no allow-same-origin).
 */
export const DOCUMENT_HTML_SANDBOX = '';

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function pct(value: number): string {
  return `${Number((clampUnit(value) * 100).toFixed(2))}%`;
}

/**
 * Builds an Annotorious / W3C Web Annotation FragmentSelector using percentage
 * spatial coordinates (`xywh=percent:x,y,w,h`).
 */
export function buildRectFragmentSelector(rect: NormalizedRect): W3CSelector {
  const x = clampUnit(rect.x);
  const y = clampUnit(rect.y);
  const w = Math.max(0.01, Math.min(1 - x, rect.w));
  const h = Math.max(0.01, Math.min(1 - y, rect.h));
  const xPct = Number((x * 100).toFixed(2));
  const yPct = Number((y * 100).toFixed(2));
  const wPct = Number((w * 100).toFixed(2));
  const hPct = Number((h * 100).toFixed(2));
  return {
    type: 'FragmentSelector',
    conformsTo: 'http://www.w3.org/TR/media-frags/',
    value: `xywh=percent:${xPct},${yPct},${wPct},${hPct}`,
  };
}

/**
 * Builds an Annotorious / W3C Web Annotation SvgSelector using normalized 0..1000
 * SVG coordinate space so annotations scale independently of zoom level.
 */
export function buildPolygonSvgSelector(
  points: Array<[number, number]>
): W3CSelector {
  const serialized = points
    .map(([px, py]) => {
      const sx = Math.round(clampUnit(px) * 1000);
      const sy = Math.round(clampUnit(py) * 1000);
      return `${sx},${sy}`;
    })
    .join(' ');
  return {
    type: 'SvgSelector',
    value: `<svg viewBox="0 0 1000 1000"><polygon points="${serialized}" /></svg>`,
  };
}

/** Parses W3C FragmentSelector or SvgSelector back into normalized shapes. */
export function parseW3CSelector(selector?: W3CSelector): {
  rect?: NormalizedRect;
  polygon?: Array<[number, number]>;
} {
  if (!selector || typeof selector.value !== 'string') return {};
  if (selector.type === 'FragmentSelector') {
    const m = selector.value.match(
      /^xywh=percent:([\d.]+),([\d.]+),([\d.]+),([\d.]+)$/
    );
    if (m) {
      return {
        rect: {
          x: clampUnit(Number(m[1]) / 100),
          y: clampUnit(Number(m[2]) / 100),
          w: clampUnit(Number(m[3]) / 100),
          h: clampUnit(Number(m[4]) / 100),
        },
      };
    }
  }
  if (selector.type === 'SvgSelector') {
    const ptsMatch = selector.value.match(/points="([^"]+)"/);
    if (ptsMatch) {
      const polygon: Array<[number, number]> = [];
      for (const pair of ptsMatch[1]!.trim().split(/\s+/)) {
        const [rawX, rawY] = pair.split(',');
        const x = Number(rawX);
        const y = Number(rawY);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          polygon.push([clampUnit(x / 1000), clampUnit(y / 1000)]);
        }
      }
      if (polygon.length >= 3) {
        return { polygon };
      }
    }
  }
  return {};
}

export function buildImageRectAnchor(
  rect: NormalizedRect,
  label?: string
): DocumentAnchor {
  const normalized: NormalizedRect = {
    x: clampUnit(rect.x),
    y: clampUnit(rect.y),
    w: Math.max(0.01, Math.min(1 - clampUnit(rect.x), rect.w)),
    h: Math.max(0.01, Math.min(1 - clampUnit(rect.y), rect.h)),
  };
  return {
    kind: 'image_rect',
    label:
      label ||
      `Region (${pct(normalized.x)}, ${pct(normalized.y)}, ${pct(normalized.w)} x ${pct(normalized.h)})`,
    rect: normalized,
    w3cSelector: buildRectFragmentSelector(normalized),
  };
}

export function buildImagePolygonAnchor(
  points: Array<[number, number]>,
  label?: string
): DocumentAnchor {
  const clamped: Array<[number, number]> = points.map(([x, y]) => [
    clampUnit(x),
    clampUnit(y),
  ]);
  return {
    kind: 'image_polygon',
    label: label || `Polygon (${clamped.length} vertices)`,
    polygon: clamped,
    w3cSelector: buildPolygonSvgSelector(clamped),
  };
}

export function colIndexToLetters(oneBasedIndex: number): string {
  let n = oneBasedIndex;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || 'A';
}

export function colLettersToIndex(letters: string): number {
  let result = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i++) {
    const code = upper.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    result = result * 26 + (code - 64);
  }
  return result;
}

export function parseA1Ref(ref: string): { col: number; row: number } | null {
  const m = ref
    .trim()
    .toUpperCase()
    .match(/^([A-Z]+)(\d+)$/);
  if (!m) return null;
  const col = colLettersToIndex(m[1]!);
  const row = Number.parseInt(m[2]!, 10);
  if (col < 1 || !Number.isFinite(row) || row < 1) return null;
  return { col, row };
}

export function normalizeCellRange(aRef: string, bRef: string): string {
  const a = parseA1Ref(aRef);
  const b = parseA1Ref(bRef);
  if (!a || !b) return aRef.toUpperCase();
  const minCol = Math.min(a.col, b.col);
  const maxCol = Math.max(a.col, b.col);
  const minRow = Math.min(a.row, b.row);
  const maxRow = Math.max(a.row, b.row);
  const start = `${colIndexToLetters(minCol)}${minRow}`;
  const end = `${colIndexToLetters(maxCol)}${maxRow}`;
  return start === end ? start : `${start}:${end}`;
}

export function isCellInRange(ref: string, range?: string): boolean {
  if (!range) return false;
  const target = parseA1Ref(ref);
  if (!target) return false;
  const parts = range.trim().toUpperCase().split(':');
  const start = parseA1Ref(parts[0] ?? '');
  const end = parseA1Ref(parts[1] ?? parts[0] ?? '');
  if (!start || !end) return false;
  return (
    target.col >= Math.min(start.col, end.col) &&
    target.col <= Math.max(start.col, end.col) &&
    target.row >= Math.min(start.row, end.row) &&
    target.row <= Math.max(start.row, end.row)
  );
}

export function formatRangeAnchorLabel(
  sheetName: string,
  range: string
): string {
  return sheetName ? `${sheetName}!${range}` : range;
}

export function snapshotXlsxRange(
  sheet: XlsxSheetPreview,
  range?: string
): NonNullable<DocumentAnchor['cellSnapshot']> {
  return Object.fromEntries(
    Object.entries(sheet.cells)
      .filter(([ref]) => isCellInRange(ref, range))
      .map(([ref, { value, formula, type }]) => [
        ref,
        { value, formula: formula ?? null, type },
      ])
  );
}

export interface ThreadLifecycleMeta {
  labelKey: string;
  defaultLabel: string;
  badgeClass: string;
}

export function getThreadLifecycleMeta(
  status: DocumentCommentThreadStatus
): ThreadLifecycleMeta {
  switch (status) {
    case 'ai_processing':
      return {
        labelKey: 'documentReview.status.aiProcessing',
        defaultLabel: 'AI processing',
        badgeClass:
          'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300',
      };
    case 'pending_review':
      return {
        labelKey: 'documentReview.status.pendingReview',
        defaultLabel: 'Pending review',
        badgeClass:
          'border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300',
      };
    case 'resolved':
      return {
        labelKey: 'documentReview.status.resolved',
        defaultLabel: 'Resolved',
        badgeClass:
          'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
      };
    default:
      return {
        labelKey: 'documentReview.status.open',
        defaultLabel: 'Open',
        badgeClass: 'border-line bg-surface-subtle text-ink',
      };
  }
}

/** Encodes a Work workspace file into the canonical `work:<taskId>:<base64url>` ID. */
export function buildWorkReviewFileId(
  taskId: string,
  workspacePath: string
): string {
  const bytes = new TextEncoder().encode(workspacePath);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  const base64url = btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `work:${taskId}:${base64url}`;
}
