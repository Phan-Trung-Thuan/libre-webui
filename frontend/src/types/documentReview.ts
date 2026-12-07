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

export type DocumentReviewSourceKind =
  'document' | 'work' | 'artifact' | 'storage';

export type DocumentPreviewFormat =
  'docx' | 'xlsx' | 'pptx' | 'pdf' | 'image' | 'markdown' | 'html' | 'text';

export type DocumentAnchorKind =
  | 'docx_text'
  | 'docx_object'
  | 'xlsx_range'
  | 'pptx_shape'
  | 'pdf_text'
  | 'pdf_region'
  | 'image_rect'
  | 'image_polygon'
  | 'markdown_range'
  | 'html_range';

export type DocumentCommentThreadStatus =
  'open' | 'ai_processing' | 'pending_review' | 'resolved';

export type DocumentAnchorStatus = 'attached' | 'reanchored' | 'conflict';

export type DocumentEditIntent = 'annotate' | 'edit_content';

export type ManualOfficeEdit = { baseRevisionId: string; value: string } & (
  | { kind: 'docx_paragraph'; blockId: string }
  | { kind: 'docx_append' }
  | { kind: 'xlsx_cell'; sheetName: string; cell: string }
  | {
      kind: 'xlsx_structure';
      sheetName: string;
      cell: string;
      axis: 'row' | 'column' | 'cell';
      action: 'insert' | 'delete';
    }
);

export interface NormalizedRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface W3CSelector {
  type: 'FragmentSelector' | 'SvgSelector';
  conformsTo?: string;
  value: string;
}

export interface DocumentAnchor {
  kind: DocumentAnchorKind;
  label?: string;
  blockId?: string;
  objectId?: string;
  quote?: string;
  prefix?: string;
  suffix?: string;
  startOffset?: number;
  endOffset?: number;
  sheetName?: string;
  range?: string;
  cellSnapshot?: Record<
    string,
    { value: string; formula?: string | null; type?: string }
  >;
  slideIndex?: number;
  shapeId?: string;
  page?: number;
  rects?: NormalizedRect[];
  rect?: NormalizedRect;
  polygon?: Array<[number, number]>;
  startLine?: number;
  endLine?: number;
  w3cSelector?: W3CSelector;
}

export interface DocumentRevisionView {
  id: string;
  fileId: string;
  sourceKind: DocumentReviewSourceKind;
  revisionNumber: number;
  parentRevisionId: string | null;
  mimeType: string;
  filename: string;
  sizeBytes: number;
  sha256: string;
  createdByUserId: string | null;
  createdByKind: 'user' | 'ai' | 'system' | 'restore';
  summary: string | null;
  diff: DocumentEditDiffView | null;
  createdAt: number;
}

export interface DocumentLockView {
  fileId: string;
  lockedByUserId: string;
  reason: string | null;
  lockedAt: number;
  expiresAt: number | null;
}

export interface DocumentAccessSummary {
  canRead: boolean;
  canWrite: boolean;
  canResolve: boolean;
  mode: 'view' | 'edit';
  isLocked: boolean;
  lock: DocumentLockView | null;
  lockBlocked: boolean;
  permissionReason: string | null;
}

export interface DocxBlockPreview {
  id: string;
  kind: 'heading' | 'paragraph' | 'table' | 'object';
  level?: number;
  text: string;
  rows?: string[][];
  objectName?: string;
  paragraphIndex?: number;
}

export interface DocxStructuredPreview {
  blocks: DocxBlockPreview[];
  outline: Array<{ id: string; label: string; level: number }>;
}

export interface XlsxCellPreview {
  ref: string;
  value: string;
  formula?: string | null;
  type: 'number' | 'string' | 'boolean' | 'formula' | 'empty';
}

export interface XlsxSheetPreview {
  name: string;
  sheetPath: string;
  rows: number;
  cols: number;
  cells: Record<string, XlsxCellPreview>;
}

export interface XlsxStructuredPreview {
  sheets: XlsxSheetPreview[];
}

export interface PptxShapePreview {
  shapeId: string;
  name: string;
  text: string;
}

export interface PptxSlidePreview {
  slideIndex: number;
  slidePath: string;
  title: string;
  shapes: PptxShapePreview[];
}

export interface PptxStructuredPreview {
  slides: PptxSlidePreview[];
}

export interface PdfPageMetaPreview {
  pageNumber: number;
  width: number;
  height: number;
  textSnippet: string;
  hasText: boolean;
}

export interface PdfStructuredPreview {
  pageCount: number;
  hasTextLayer: boolean;
  pages: PdfPageMetaPreview[];
}

export interface ImageStructuredPreview {
  width: number | null;
  height: number | null;
  mimeType: string;
}

export interface MarkdownHtmlStructuredPreview {
  content: string;
  outline: Array<{ line: number; level: number; label: string }>;
  sandboxed: boolean;
}

export interface DocumentEditDiffHunk {
  type: 'context' | 'add' | 'remove';
  line: string;
  lineNumber?: number;
}

export interface DocumentEditCellChange {
  sheetName: string;
  ref: string;
  beforeValue: string;
  afterValue: string;
  beforeFormula?: string | null;
  afterFormula?: string | null;
}

export interface PdfLayoutCheckResult {
  status: 'ok' | 'warning';
  overflowDetected: boolean;
  details: string[];
}

export interface DocumentEditDiffView {
  kind: 'text' | 'cells' | 'image' | 'pdf' | 'annotation' | 'conversion';
  generatedDocument?: { id: string; filename: string };
  summary: string;
  editIntent: DocumentEditIntent;
  beforeText?: string;
  afterText?: string;
  hunks?: DocumentEditDiffHunk[];
  cellChanges?: DocumentEditCellChange[];
  beforeRevisionId?: string;
  afterRevisionId?: string;
  layoutCheck?: PdfLayoutCheckResult;
}

export interface DocumentCommentMessageView {
  id: string;
  threadId: string;
  authorUserId: string | null;
  authorKind: 'user' | 'ai' | 'system';
  body: string;
  promptKind?: 'pdf_word_offer';
  mentionsAi: boolean;
  targetRevisionId: string | null;
  diff: DocumentEditDiffView | null;
  createdAt: number;
}

export interface DocumentCommentThreadView {
  id: string;
  fileId: string;
  revisionId: string;
  currentRevisionId: string;
  anchorKind: DocumentAnchorKind;
  anchor: DocumentAnchor;
  anchorStatus: DocumentAnchorStatus;
  conflictDetail: string | null;
  editIntent: DocumentEditIntent;
  status: DocumentCommentThreadStatus;
  createdByUserId: string;
  resolvedByUserId: string | null;
  resolvedAt: number | null;
  createdAt: number;
  updatedAt: number;
  messages: DocumentCommentMessageView[];
}

export interface DocumentPreviewPayload {
  fileId: string;
  sourceKind: DocumentReviewSourceKind;
  filename: string;
  mimeType: string;
  format: DocumentPreviewFormat;
  revision: DocumentRevisionView;
  revisions: DocumentRevisionView[];
  access: DocumentAccessSummary;
  conversionError?: string | null;
  docx?: DocxStructuredPreview;
  xlsx?: XlsxStructuredPreview;
  pptx?: PptxStructuredPreview;
  pdf?: PdfStructuredPreview;
  image?: ImageStructuredPreview;
  markdown?: MarkdownHtmlStructuredPreview;
  html?: MarkdownHtmlStructuredPreview;
}

export interface CreateDocumentCommentInput {
  revisionId: string;
  anchor: DocumentAnchor;
  body: string;
  editIntent?: DocumentEditIntent;
  triggerAi?: boolean;
  autoAi?: boolean;
  model?: string;
  providerSelection?: unknown;
  allowRemoteProviderConsent?: boolean;
  sourceKind?: DocumentReviewSourceKind;
}

export interface ReplyDocumentCommentInput {
  body: string;
  editIntent?: DocumentEditIntent;
  triggerAi?: boolean;
  autoAi?: boolean;
  model?: string;
  providerSelection?: unknown;
  allowRemoteProviderConsent?: boolean;
  baseRevisionId?: string;
}

export interface DocumentCommentActionResult {
  thread: DocumentCommentThreadView;
  createdRevision?: DocumentRevisionView | null;
  conflict?: boolean;
  latestRevisionId?: string;
}

export interface DocumentPreviewTarget {
  fileId: string;
  sourceKind?: DocumentReviewSourceKind;
  filename?: string;
  workTaskId?: string;
  workPath?: string;
  initialContent?: string;
  initialMimeType?: string;
  initialRevisionId?: string;
  initialPage?: number;
  initialSheet?: string;
  initialBlockId?: string;
  initialThreadId?: string;
}
