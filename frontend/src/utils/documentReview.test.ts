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

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildImagePolygonAnchor,
  buildImageRectAnchor,
  buildPolygonSvgSelector,
  buildRectFragmentSelector,
  buildWorkReviewFileId,
  colIndexToLetters,
  DOCUMENT_HTML_SANDBOX,
  formatRangeAnchorLabel,
  getThreadLifecycleMeta,
  isCellInRange,
  normalizeCellRange,
  parseW3CSelector,
} from './documentReview.ts';

test('W3C FragmentSelector and SvgSelector build and round-trip coordinates', () => {
  const rectSelector = buildRectFragmentSelector({
    x: 0.125,
    y: 0.25,
    w: 0.5,
    h: 0.3,
  });
  assert.equal(rectSelector.type, 'FragmentSelector');
  assert.equal(rectSelector.value, 'xywh=percent:12.5,25,50,30');

  const parsedRect = parseW3CSelector(rectSelector);
  assert.ok(parsedRect.rect);
  assert.equal(parsedRect.rect.x, 0.125);
  assert.equal(parsedRect.rect.y, 0.25);
  assert.equal(parsedRect.rect.w, 0.5);
  assert.equal(parsedRect.rect.h, 0.3);

  const polygonSelector = buildPolygonSvgSelector([
    [0.1, 0.2],
    [0.6, 0.2],
    [0.4, 0.7],
  ]);
  assert.equal(polygonSelector.type, 'SvgSelector');
  assert.match(polygonSelector.value, /points="100,200 600,200 400,700"/);

  const parsedPoly = parseW3CSelector(polygonSelector);
  assert.deepEqual(parsedPoly.polygon, [
    [0.1, 0.2],
    [0.6, 0.2],
    [0.4, 0.7],
  ]);

  const rectAnchor = buildImageRectAnchor({ x: 0.2, y: 0.3, w: 0.4, h: 0.2 });
  assert.equal(rectAnchor.kind, 'image_rect');
  assert.equal(rectAnchor.w3cSelector?.type, 'FragmentSelector');

  const polyAnchor = buildImagePolygonAnchor([
    [0.1, 0.1],
    [0.5, 0.1],
    [0.3, 0.5],
  ]);
  assert.equal(polyAnchor.kind, 'image_polygon');
  assert.equal(polyAnchor.w3cSelector?.type, 'SvgSelector');
});

test('XLSX column, range normalization, and membership helpers work accurately', () => {
  assert.equal(colIndexToLetters(1), 'A');
  assert.equal(colIndexToLetters(26), 'Z');
  assert.equal(colIndexToLetters(27), 'AA');

  assert.equal(normalizeCellRange('d5', 'b2'), 'B2:D5');
  assert.equal(normalizeCellRange('c3', 'c3'), 'C3');

  assert.equal(isCellInRange('B2', 'B2:D5'), true);
  assert.equal(isCellInRange('C4', 'B2:D5'), true);
  assert.equal(isCellInRange('D5', 'B2:D5'), true);
  assert.equal(isCellInRange('A1', 'B2:D5'), false);
  assert.equal(isCellInRange('E2', 'B2:D5'), false);
  assert.equal(formatRangeAnchorLabel('Budget', 'B2:B4'), 'Budget!B2:B4');
});

test('HTML preview enforces empty strict sandbox token and lifecycle metadata covers all states', () => {
  assert.equal(DOCUMENT_HTML_SANDBOX, '');

  for (const status of [
    'open',
    'ai_processing',
    'pending_review',
    'resolved',
  ] as const) {
    const meta = getThreadLifecycleMeta(status);
    assert.ok(meta.labelKey.startsWith('documentReview.status.'));
    assert.ok(meta.defaultLabel.length > 0);
    assert.ok(meta.badgeClass.length > 0);
  }

  const encoded = buildWorkReviewFileId('task-123', 'reports/q1 summary.md');
  assert.ok(encoded.startsWith('work:task-123:'));
});
