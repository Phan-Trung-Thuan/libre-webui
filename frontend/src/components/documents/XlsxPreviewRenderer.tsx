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
import { FunctionSquare, Table2 } from 'lucide-react';
import type {
  DocumentAnchor,
  DocumentCommentThreadView,
  XlsxStructuredPreview,
} from '@/types/documentReview';
import {
  colIndexToLetters,
  formatRangeAnchorLabel,
  isCellInRange,
  normalizeCellRange,
  snapshotXlsxRange,
} from '@/utils/documentReview';
import { cn } from '@/utils';

interface XlsxPreviewRendererProps {
  preview: XlsxStructuredPreview;
  activeSheetName: string;
  onSelectSheetName: (sheetName: string) => void;
  selectedAnchor: DocumentAnchor | null;
  threads: DocumentCommentThreadView[];
  onSelectAnchor: (anchor: DocumentAnchor, clientY?: number) => void;
  getCellDraft?: (sheetName: string, ref: string) => string | undefined;
  cellsReadOnly?: boolean;
  structureBusy?: boolean;
  onEditCell?: (
    sheetName: string,
    ref: string,
    original: string,
    value: string
  ) => void;
  onStructureEdit?: (
    sheetName: string,
    ref: string,
    axis: 'row' | 'column' | 'cell',
    action: 'insert' | 'delete'
  ) => void;
}

export const XlsxPreviewRenderer: React.FC<XlsxPreviewRendererProps> = ({
  preview,
  activeSheetName,
  onSelectSheetName,
  selectedAnchor,
  threads,
  onSelectAnchor,
  onEditCell,
  getCellDraft,
  cellsReadOnly,
  structureBusy,
  onStructureEdit,
}) => {
  const { t } = useTranslation();
  const sheet =
    preview.sheets.find(s => s.name === activeSheetName) ?? preview.sheets[0];

  const [dragStartRef, setDragStartRef] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [structure, setStructure] = useState<{
    sheetName: string;
    axis: 'row' | 'column' | 'cell';
    ref: string;
  } | null>(null);

  const visibleCols = Math.min(Math.max(sheet?.cols ?? 8, 8), 26);
  const visibleRows = Math.min(Math.max(sheet?.rows ?? 16, 16), 200);

  const activeRange =
    selectedAnchor?.kind === 'xlsx_range' &&
    (!selectedAnchor.sheetName || selectedAnchor.sheetName === sheet?.name)
      ? selectedAnchor.range
      : undefined;

  const activeCellRef = useMemo(() => {
    if (!activeRange) return 'A1';
    return activeRange.split(':')[0] || 'A1';
  }, [activeRange]);

  const activeCell = sheet?.cells[activeCellRef];
  const activeDraft = sheet && getCellDraft?.(sheet.name, activeCellRef);

  const emitRangeAnchor = (range: string, clientY?: number) => {
    if (!sheet) return;
    onSelectAnchor(
      {
        kind: 'xlsx_range',
        sheetName: sheet.name,
        range,
        label: formatRangeAnchorLabel(sheet.name, range),
        cellSnapshot: snapshotXlsxRange(sheet, range),
      },
      clientY
    );
  };

  const handleCellPointerDown = (
    ref: string,
    e: React.MouseEvent<HTMLTableCellElement>
  ) => {
    if (e.shiftKey && dragStartRef) {
      const range = normalizeCellRange(dragStartRef, ref);
      emitRangeAnchor(range, e.clientY);
      return;
    }
    setDragStartRef(ref);
    setDragging(true);
    emitRangeAnchor(ref, e.clientY);
  };

  const handleCellPointerEnter = (ref: string, clientY?: number) => {
    if (!dragging || !dragStartRef) return;
    const range = normalizeCellRange(dragStartRef, ref);
    emitRangeAnchor(range, clientY);
  };

  if (!sheet) {
    return (
      <div className='p-6 text-sm text-ink-muted'>
        {t('documentReview.emptyWorkbook', {
          defaultValue: 'No worksheets found.',
        })}
      </div>
    );
  }

  const sheetThreads = threads.filter(
    th =>
      th.anchor.kind === 'xlsx_range' &&
      (!th.anchor.sheetName || th.anchor.sheetName === sheet.name)
  );
  const menu = structure?.sheetName === sheet.name ? structure : null;
  const selectStructure = (axis: 'row' | 'column' | 'cell', ref: string) => {
    if (onStructureEdit) setStructure({ axis, ref, sheetName: sheet.name });
  };

  return (
    <div
      className='flex h-full min-h-0 flex-col select-none'
      onMouseUp={() => setDragging(false)}
      onMouseLeave={() => setDragging(false)}
    >
      {/* Formula bar */}
      <div className='flex flex-wrap items-center gap-2 border-b border-line bg-surface-raised px-3 py-2 text-xs'>
        <span className='inline-flex items-center gap-1 rounded-md border border-line bg-surface px-2 py-0.5 font-mono font-semibold text-ink'>
          {activeRange || activeCellRef}
        </span>
        <FunctionSquare className='h-4 w-4 shrink-0 text-primary-600 dark:text-primary-400' />
        <div
          dir='ltr'
          data-testid='xlsx-formula-bar'
          className='min-w-0 flex-1 truncate rounded-md border border-line bg-surface px-2.5 py-1 font-mono text-ink'
        >
          {activeDraft ??
            (activeCell?.formula
              ? `${activeCell.formula}  (value: ${activeCell.value})`
              : activeCell?.value ||
                t('documentReview.xlsx.emptyCell', {
                  defaultValue:
                    '(empty cell — click or drag cells to select a range)',
                }))}
        </div>
      </div>

      {menu && onStructureEdit && (
        <div
          data-testid='xlsx-structure-actions'
          className='flex items-center gap-2 border-b border-line px-3 py-1.5 text-xs'
        >
          <span dir='ltr' className='font-mono'>
            {menu.axis === 'row'
              ? menu.ref.slice(1)
              : menu.axis === 'column'
                ? menu.ref.slice(0, -1)
                : menu.ref}
          </span>
          <button
            type='button'
            disabled={structureBusy}
            className='rounded px-2 py-1 hover:bg-interactive-hover disabled:opacity-40'
            onClick={() => {
              onStructureEdit(sheet.name, menu.ref, menu.axis, 'insert');
              setStructure(null);
            }}
          >
            {t('composer.variables.insert')}
          </button>
          <button
            type='button'
            disabled={structureBusy}
            className='rounded px-2 py-1 text-red-600 hover:bg-interactive-hover disabled:opacity-40 dark:text-red-400'
            onClick={() => {
              onStructureEdit(sheet.name, menu.ref, menu.axis, 'delete');
              setStructure(null);
            }}
          >
            {t('common.delete')}
          </button>
          <button
            type='button'
            className='rounded px-2 py-1 text-ink-muted hover:bg-interactive-hover'
            onClick={() => setStructure(null)}
          >
            {t('common.cancel')}
          </button>
        </div>
      )}

      {/* Grid */}
      <div className='min-h-0 flex-1 overflow-auto bg-canvas p-3'>
        <table className='border-collapse bg-surface text-xs font-mono'>
          <thead>
            <tr>
              <th className='sticky start-0 top-0 z-20 w-10 border border-line bg-surface-raised px-1.5 py-1 text-center text-[11px] font-medium text-ink-muted' />
              {Array.from({ length: visibleCols }, (_, cIdx) => {
                const colLetter = colIndexToLetters(cIdx + 1);
                return (
                  <th
                    key={colLetter}
                    className='sticky top-0 z-10 min-w-[92px] border border-line bg-surface-raised px-2 py-1 text-center text-[11px] font-medium text-ink-muted'
                  >
                    {onStructureEdit ? (
                      <button
                        type='button'
                        className='w-full'
                        data-testid={`xlsx-column-${colLetter}`}
                        onClick={() =>
                          selectStructure('column', `${colLetter}1`)
                        }
                        onContextMenu={event => {
                          event.preventDefault();
                          selectStructure('column', `${colLetter}1`);
                        }}
                      >
                        {colLetter}
                      </button>
                    ) : (
                      colLetter
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: visibleRows }, (_, rIdx) => {
              const rowNum = rIdx + 1;
              return (
                <tr key={rowNum}>
                  <th className='sticky start-0 z-10 border border-line bg-surface-raised px-1.5 py-1 text-center text-[11px] font-normal text-ink-muted'>
                    {onStructureEdit ? (
                      <button
                        type='button'
                        className='w-full'
                        data-testid={`xlsx-row-${rowNum}`}
                        onClick={() => selectStructure('row', `A${rowNum}`)}
                        onContextMenu={event => {
                          event.preventDefault();
                          selectStructure('row', `A${rowNum}`);
                        }}
                      >
                        {rowNum}
                      </button>
                    ) : (
                      rowNum
                    )}
                  </th>
                  {Array.from({ length: visibleCols }, (_, cIdx) => {
                    const ref = `${colIndexToLetters(cIdx + 1)}${rowNum}`;
                    const cell = sheet.cells[ref];
                    const draft = getCellDraft?.(sheet.name, ref);
                    const selected = menu
                      ? menu.axis === 'row'
                        ? menu.ref === `A${rowNum}`
                        : menu.axis === 'column'
                          ? menu.ref === `${colIndexToLetters(cIdx + 1)}1`
                          : menu.ref === ref
                      : isCellInRange(ref, activeRange);
                    const hasThread = sheetThreads.some(th =>
                      isCellInRange(ref, th.anchor.range)
                    );
                    return (
                      <td
                        key={ref}
                        onMouseDown={event => {
                          if (event.button !== 0) return;
                          setStructure(null);
                          handleCellPointerDown(ref, event);
                        }}
                        onContextMenu={event => {
                          if (onStructureEdit) {
                            event.preventDefault();
                            selectStructure('cell', ref);
                          }
                        }}
                        onMouseEnter={event =>
                          handleCellPointerEnter(ref, event.clientY)
                        }
                        className={cn(
                          'border border-line p-0 transition-colors',
                          selected
                            ? 'bg-primary-500/15 ring-1 ring-inset ring-primary-500'
                            : hasThread
                              ? 'bg-amber-500/12'
                              : 'hover:bg-surface-subtle'
                        )}
                      >
                        {onEditCell ? (
                          <input
                            aria-label={ref}
                            type='text'
                            size={1}
                            dir='auto'
                            autoComplete='off'
                            data-testid={`xlsx-cell-${ref}`}
                            maxLength={16000}
                            readOnly={cellsReadOnly}
                            value={draft ?? cell?.value ?? ''}
                            onFocus={() => {
                              if (!dragging && activeRange !== ref)
                                emitRangeAnchor(ref);
                            }}
                            onChange={event =>
                              onEditCell(
                                sheet.name,
                                ref,
                                cell?.value ?? '',
                                event.target.value.replace(/\t/g, ' ')
                              )
                            }
                            className='block h-7 w-full min-w-0 bg-transparent px-2 text-start text-ink focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary-500'
                          />
                        ) : (
                          <button
                            type='button'
                            data-testid={`xlsx-cell-${ref}`}
                            onClick={e => {
                              if (e.detail === 0) emitRangeAnchor(ref);
                            }}
                            className='flex h-7 w-full items-center justify-between gap-1 px-2 text-start text-ink focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary-500'
                            title={
                              cell?.formula
                                ? `${ref}: ${cell.formula} = ${cell.value}`
                                : `${ref}: ${cell?.value ?? ''}`
                            }
                          >
                            <span className='truncate'>
                              {cell?.value ?? ''}
                            </span>
                            {cell?.formula && (
                              <span className='shrink-0 text-[9px] text-primary-600 dark:text-primary-400'>
                                fx
                              </span>
                            )}
                          </button>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Sheet Tabs */}
      <div className='flex items-center gap-1 overflow-x-auto border-t border-line bg-surface-raised px-3 py-1.5'>
        <Table2 className='me-1 h-3.5 w-3.5 shrink-0 text-ink-muted' />
        {preview.sheets.map(s => (
          <button
            key={s.name}
            type='button'
            onClick={() => onSelectSheetName(s.name)}
            className={cn(
              'shrink-0 rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
              s.name === sheet.name
                ? 'bg-primary-600 text-white'
                : 'text-ink-muted hover:bg-surface-subtle hover:text-ink'
            )}
          >
            {s.name}
          </button>
        ))}
      </div>
    </div>
  );
};
