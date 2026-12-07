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

import { crc32, deflateSync, inflateSync } from 'node:zlib';
import type {
  DocumentAnchor,
  DocumentEditCellChange,
  DocumentEditDiffHunk,
  DocumentEditDiffView,
  DocumentEditIntent,
  DocumentPreviewFormat,
  DocxBlockPreview,
  DocxStructuredPreview,
  ImageStructuredPreview,
  MarkdownHtmlStructuredPreview,
  PdfPageMetaPreview,
  PdfStructuredPreview,
  PptxShapePreview,
  PptxSlidePreview,
  PptxStructuredPreview,
  XlsxCellPreview,
  XlsxSheetPreview,
  XlsxStructuredPreview,
} from '../types/index.js';
import {
  readZipArchive,
  writeZipArchive,
  ZipArchiveError,
} from '../utils/zipArchive.js';

export class DocumentConversionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DocumentConversionError';
  }
}

export interface ParsedPreviewSections {
  docx?: DocxStructuredPreview;
  xlsx?: XlsxStructuredPreview;
  pptx?: PptxStructuredPreview;
  pdf?: PdfStructuredPreview;
  image?: ImageStructuredPreview;
  markdown?: MarkdownHtmlStructuredPreview;
  html?: MarkdownHtmlStructuredPreview;
}

export interface XlsxCellUpdateSpec {
  value?: string | number | null;
  formula?: string | null;
  literalText?: boolean;
}

export interface AppliedDocumentEditResult {
  updatedBuffer: Buffer;
  updatedMimeType: string;
  diff: DocumentEditDiffView;
}

export interface ReanchorEvaluation {
  status: 'attached' | 'reanchored' | 'conflict';
  anchor: DocumentAnchor;
  reason?: string;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let pdfjsLib: typeof import('pdfjs-dist/legacy/build/pdf.mjs') | null = null;
async function getPdfjs() {
  if (!pdfjsLib) {
    pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  }
  return pdfjsLib;
}

export async function extractPdfPagesForWord(
  buffer: Buffer
): Promise<string[]> {
  const pdfjs = await getPdfjs();
  const task = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: false,
    disableFontFace: true,
  });
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 200) {
      throw new DocumentConversionError(
        'Word conversion supports PDFs up to 200 pages.'
      );
    }
    const pages: string[] = [];
    let characters = 0;
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const { items } = await page.getTextContent();
      const text = items
        .map(item =>
          'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : ''
        )
        .join('')
        .trim();
      characters += text.length;
      if (!text || characters > 250_000) {
        throw new DocumentConversionError(
          'Word conversion requires readable text on every page and supports up to 250,000 characters.'
        );
      }
      pages.push(text);
      page.cleanup();
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

export function resolvePreviewFormat(
  filename: string,
  mimeType: string
): DocumentPreviewFormat {
  const lowerName = filename.toLowerCase();
  const ext = lowerName.includes('.') ? lowerName.split('.').pop() || '' : '';
  const mime = mimeType.toLowerCase().split(';')[0].trim();

  if (ext === 'docx' || mime.includes('wordprocessingml')) return 'docx';
  if (ext === 'xlsx' || mime.includes('spreadsheetml')) return 'xlsx';
  if (ext === 'pptx' || mime.includes('presentationml')) return 'pptx';
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (
    ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext) ||
    ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mime)
  ) {
    return 'image';
  }
  if (['md', 'markdown', 'mdx'].includes(ext) || mime.includes('markdown')) {
    return 'markdown';
  }
  if (['html', 'htm', 'xhtml'].includes(ext) || mime.includes('html')) {
    return 'html';
  }
  return 'text';
}

const decodeXmlEntities = (value: string): string =>
  value.replace(
    /&(amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#[0-9]+);/g,
    (_m, entity: string) => {
      switch (entity) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default: {
          const cp = entity.startsWith('#x')
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
            ? String.fromCodePoint(cp)
            : '';
        }
      }
    }
  );

const encodeXmlEntities = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const extractTagText = (xml: string, tagName: string): string[] => {
  const results: string[] = [];
  const pattern = new RegExp(
    `<${tagName}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</${tagName}>)`,
    'g'
  );
  for (const match of xml.matchAll(pattern)) {
    results.push(match[1] === undefined ? '' : decodeXmlEntities(match[1]));
  }
  return results;
};

function readArchiveSafely(buffer: Buffer, formatLabel: string) {
  try {
    return readZipArchive(buffer);
  } catch (error) {
    const message =
      error instanceof ZipArchiveError
        ? error.message
        : `Corrupted ${formatLabel} archive`;
    throw new DocumentConversionError(
      `Failed to convert ${formatLabel} preview: ${message}`
    );
  }
}

/** Extracts paragraphs, headings, tables, and embedded objects from DOCX. */
export function parseDocxPreview(
  buffer: Buffer,
  paragraphSpans?: Map<string, { start: number; end: number }>
): DocxStructuredPreview {
  const archive = readArchiveSafely(buffer, 'DOCX');
  const docEntry = archive.read('word/document.xml');
  if (!docEntry) {
    throw new DocumentConversionError(
      'Invalid DOCX archive: missing word/document.xml'
    );
  }
  const xml = docEntry.toString('utf8');
  const bodyMatch = xml.match(/<w:body(?:\s[^>]*)?>/);
  const bodyStart = bodyMatch ? bodyMatch.index! + bodyMatch[0].length : 0;
  const bodyEnd = bodyMatch ? xml.lastIndexOf('</w:body>') : xml.length;
  const bodyXml = xml.slice(bodyStart, bodyEnd);

  const blocks: DocxBlockPreview[] = [];
  const outline: Array<{ id: string; label: string; level: number }> = [];

  // Scan top-level <w:p> and <w:tbl> segments cleanly without nesting ambiguity
  let cursor = 0;
  let paragraphCount = 0;
  let tableCount = 0;
  let objectCount = 0;

  while (cursor < bodyXml.length) {
    const nextP = bodyXml.indexOf('<w:p', cursor);
    const nextTbl = bodyXml.indexOf('<w:tbl', cursor);
    let nextIdx = -1;
    let kind: 'p' | 'tbl' | null = null;

    if (nextP >= 0 && (nextTbl < 0 || nextP < nextTbl)) {
      const charAfter = bodyXml[nextP + 4];
      if (charAfter === '>' || charAfter === ' ' || charAfter === '/') {
        nextIdx = nextP;
        kind = 'p';
      } else {
        cursor = nextP + 4;
        continue;
      }
    } else if (nextTbl >= 0) {
      const charAfter = bodyXml[nextTbl + 6];
      if (charAfter === '>' || charAfter === ' ') {
        nextIdx = nextTbl;
        kind = 'tbl';
      } else {
        cursor = nextTbl + 6;
        continue;
      }
    }

    if (nextIdx < 0 || !kind) break;

    if (kind === 'p') {
      const closeTag = '</w:p>';
      const openEnd = bodyXml.indexOf('>', nextIdx);
      if (openEnd < 0) break;
      const selfClosing = bodyXml[openEnd - 1] === '/';
      const endIdx = selfClosing
        ? openEnd + 1
        : bodyXml.indexOf(closeTag, openEnd);
      if (endIdx < 0) break;
      const slice = selfClosing
        ? bodyXml.slice(nextIdx, endIdx)
        : bodyXml.slice(nextIdx, endIdx + closeTag.length);
      cursor = selfClosing ? endIdx : endIdx + closeTag.length;

      const text = readDocxInlineText(slice);
      const styleMatch = slice.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/);
      const style = styleMatch ? styleMatch[1]! : '';
      const headingMatch = style.match(/^(?:Heading|Title)(\d)?$/i);
      const level = headingMatch
        ? Number.parseInt(headingMatch[1] || '1', 10)
        : undefined;

      const hasObject =
        slice.includes('<w:drawing') || slice.includes('<w:pict');
      if (hasObject) {
        const nameMatch = slice.match(/<wp:docPr\b[^>]*name="([^"]+)"/);
        const objId = `obj-${objectCount++}`;
        blocks.push({
          id: objId,
          kind: 'object',
          objectName: nameMatch ? decodeXmlEntities(nameMatch[1]!) : objId,
          text:
            text ||
            (nameMatch ? decodeXmlEntities(nameMatch[1]!) : 'Embedded object'),
          paragraphIndex: paragraphCount,
        });
      }

      if (text || !hasObject) {
        const blockId = `p-${paragraphCount}`;
        paragraphSpans?.set(blockId, {
          start: bodyStart + nextIdx,
          end: bodyStart + cursor,
        });
        const pKind = level ? 'heading' : 'paragraph';
        blocks.push({
          id: blockId,
          kind: pKind,
          ...(level ? { level } : {}),
          text,
          paragraphIndex: paragraphCount,
        });
        if (level && text) {
          outline.push({ id: blockId, label: text, level });
        }
        paragraphCount += 1;
      }
    } else {
      const tableTags = /<\/?w:tbl(?=[\s>])[^>]*>/g;
      tableTags.lastIndex = nextIdx;
      let depth = 0;
      let tag: RegExpExecArray | null;
      while ((tag = tableTags.exec(bodyXml))) {
        depth += tag[0].startsWith('</') ? -1 : 1;
        if (depth === 0) break;
      }
      if (!tag) break;
      cursor = tableTags.lastIndex;
      const slice = bodyXml.slice(nextIdx, cursor);

      const rows: string[][] = [];
      for (const rowMatch of slice.matchAll(
        /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g
      )) {
        const rowCells: string[] = [];
        for (const cellMatch of rowMatch[1]!.matchAll(
          /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g
        )) {
          rowCells.push(extractTagText(cellMatch[1]!, 'w:t').join('').trim());
        }
        if (rowCells.length > 0) rows.push(rowCells);
      }

      const tblId = `tbl-${tableCount++}`;
      const summaryText = rows.map(r => r.join(' | ')).join('\n');
      blocks.push({
        id: tblId,
        kind: 'table',
        text: summaryText,
        rows,
      });
    }
  }

  return { blocks, outline };
}

const docxInlineNodes =
  /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:(?:br|cr)\b[^>]*\/>/g;
const readDocxInlineText = (xml: string) =>
  [...xml.matchAll(docxInlineNodes)]
    .map(node => (node[1] === undefined ? '\n' : decodeXmlEntities(node[1])))
    .join('');
const encodeDocxInlineText = (text: string) =>
  text
    .split('\n')
    .map(line => `<w:t xml:space="preserve">${encodeXmlEntities(line)}</w:t>`)
    .join('<w:br/>');

function replaceManualParagraphText(paragraph: string, value: string) {
  const before = readDocxInlineText(paragraph);
  if (before === value) return { before, paragraph };
  let prefix = 0;
  while (
    prefix < before.length &&
    prefix < value.length &&
    before[prefix] === value[prefix]
  )
    prefix++;
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < value.length - prefix &&
    before[before.length - 1 - suffix] === value[value.length - 1 - suffix]
  )
    suffix++;
  let offset = 0;
  let inserted = false;
  const next = paragraph.replace(docxInlineNodes, (node, encoded?: string) => {
    const text = encoded === undefined ? '\n' : decodeXmlEntities(encoded);
    const start = offset;
    offset += text.length;
    if (
      (offset <= prefix && offset < before.length) ||
      start > before.length - suffix
    )
      return node;
    const left = text.slice(0, Math.max(0, prefix - start));
    const right = text.slice(Math.max(0, before.length - suffix - start));
    const replacement = inserted
      ? ''
      : value.slice(prefix, value.length - suffix);
    inserted = true;
    return encodeDocxInlineText(left + replacement + right);
  });
  if (inserted) return { before, paragraph: next };
  const run = `<w:r>${encodeDocxInlineText(value)}</w:r>`;
  return {
    before,
    paragraph: next.endsWith('/>')
      ? `${next.slice(0, -2)}>${run}</w:p>`
      : next.replace(/<\/w:p>$/, () => `${run}</w:p>`),
  };
}

export function applyManualDocxAutosave(
  buffer: Buffer,
  paragraphs: ReadonlyArray<readonly [string, string]>
): AppliedDocumentEditResult {
  const spans = new Map<string, { start: number; end: number }>();
  parseDocxPreview(buffer, spans);
  const entries = readArchiveSafely(buffer, 'DOCX').readAllEntries();
  let xml = entries.get('word/document.xml')!.toString('utf8');
  const patches = paragraphs
    .map(([blockId, value]) => {
      const span = spans.get(blockId);
      if (!span)
        throw new DocumentConversionError(
          'Target Word paragraph no longer exists.'
        );
      return { ...span, value };
    })
    .sort((a, b) => b.start - a.start);
  const hunks: DocumentEditDiffHunk[] = [];
  for (const { start, end, value } of patches) {
    const edit = replaceManualParagraphText(xml.slice(start, end), value);
    xml = xml.slice(0, start) + edit.paragraph + xml.slice(end);
    hunks.push(...computeLineDiffHunks(edit.before, value));
  }
  entries.set('word/document.xml', Buffer.from(xml));
  return {
    updatedBuffer: writeZipArchive(entries),
    updatedMimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    diff: {
      kind: 'text',
      editIntent: 'edit_content',
      summary: 'Autosaved Word text',
      hunks: hunks.slice(0, 120),
    },
  };
}

export function applyManualDocxEdit(
  buffer: Buffer,
  value: string,
  blockId?: string
): AppliedDocumentEditResult {
  const [firstLine = '', ...following] = value.split('\n');
  const paragraphXml = (line: string) =>
    `<w:p><w:r><w:t xml:space="preserve">${encodeXmlEntities(line)}</w:t></w:r></w:p>`;
  const rest = following.map(paragraphXml).join('');
  const spans = new Map<string, { start: number; end: number }>();
  parseDocxPreview(buffer, spans);
  const archive = readArchiveSafely(buffer, 'DOCX');
  const entries = archive.readAllEntries();
  let xml = entries.get('word/document.xml')!.toString('utf8');
  let before = '';
  if (blockId) {
    const span = spans.get(blockId);
    if (!span)
      throw new DocumentConversionError(
        'Target Word paragraph no longer exists.'
      );
    const edit = replaceManualParagraphText(
      xml.slice(span.start, span.end),
      firstLine
    );
    before = edit.before;
    xml =
      xml.slice(0, span.start) + edit.paragraph + rest + xml.slice(span.end);
  } else {
    const end = xml.lastIndexOf('</w:body>');
    if (end < 0)
      throw new DocumentConversionError('Missing Word document body.');
    const sections = [
      ...xml
        .slice(0, end)
        .matchAll(/<w:sectPr\b[^>]*?(?:\/>|>[\s\S]*?<\/w:sectPr>)/g),
    ];
    const section = sections[sections.length - 1];
    const offset =
      section?.index !== undefined &&
      !xml.slice(section.index + section[0].length, end).trim()
        ? section.index
        : end;
    xml = `${xml.slice(0, offset)}${paragraphXml(firstLine)}${rest}${xml.slice(offset)}`;
  }
  entries.set('word/document.xml', Buffer.from(xml));
  const summary = blockId ? 'Edited Word paragraph' : 'Added Word paragraph';
  return {
    updatedBuffer: writeZipArchive(entries),
    updatedMimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    diff: {
      kind: 'text',
      editIntent: 'edit_content',
      summary,
      beforeText: before,
      afterText: value,
      hunks: computeLineDiffHunks(before, value),
    },
  };
}

export function colLettersToIndex(col: string): number {
  let result = 0;
  const upper = col.toUpperCase();
  for (let i = 0; i < upper.length; i++) {
    const code = upper.charCodeAt(i);
    if (code < 65 || code > 90) return -1;
    result = result * 26 + (code - 64);
  }
  return result;
}

export function indexToColLetters(index: number): string {
  let n = index;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || 'A';
}

export function parseCellRef(ref: string): { col: number; row: number } | null {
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

export function expandCellRange(range: string): string[] {
  const cleaned = range.trim().toUpperCase();
  if (!cleaned) return [];
  const parts = cleaned.split(':');
  if (parts.length === 1) {
    return parseCellRef(parts[0]!) ? [parts[0]!] : [];
  }
  if (parts.length === 2) {
    const a = parseCellRef(parts[0]!);
    const b = parseCellRef(parts[1]!);
    if (!a || !b) return [];
    const r1 = Math.min(a.row, b.row);
    const r2 = Math.max(a.row, b.row);
    const c1 = Math.min(a.col, b.col);
    const c2 = Math.max(a.col, b.col);
    if ((r2 - r1 + 1) * (c2 - c1 + 1) > 1000) {
      throw new DocumentConversionError(
        'Selected cell range exceeds 1,000 cells.'
      );
    }
    const refs: string[] = [];
    for (let r = r1; r <= r2; r++) {
      for (let c = c1; c <= c2; c++) {
        refs.push(`${indexToColLetters(c)}${r}`);
      }
    }
    return refs;
  }
  return [];
}

function readSharedStrings(
  archive: ReturnType<typeof readZipArchive>
): string[] {
  const sst = archive.read('xl/sharedStrings.xml');
  if (!sst) return [];
  const xml = sst.toString('utf8');
  const out: string[] = [];
  for (const si of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    out.push(extractTagText(si[1]!, 't').join(''));
  }
  return out;
}

function resolveXlsxSheetsMeta(archive: ReturnType<typeof readZipArchive>) {
  const wbBuf = archive.read('xl/workbook.xml');
  if (!wbBuf) {
    throw new DocumentConversionError(
      'Invalid XLSX archive: missing xl/workbook.xml'
    );
  }
  const wbXml = wbBuf.toString('utf8');
  const relsBuf = archive.read('xl/_rels/workbook.xml.rels');
  const relsXml = relsBuf ? relsBuf.toString('utf8') : '';

  const targetByRid = new Map<string, string>();
  for (const relMatch of relsXml.matchAll(/<Relationship\b([^>]*?)\/?\s*>/g)) {
    const attrs = relMatch[1]!;
    const id = attrs.match(/\bId="([^"]+)"/)?.[1];
    const target = attrs.match(/\bTarget="([^"]+)"/)?.[1];
    if (id && target) {
      const normalized = target.startsWith('/')
        ? target.slice(1)
        : target.startsWith('xl/')
          ? target
          : `xl/${target.replace(/^\.\//, '')}`;
      targetByRid.set(id, normalized);
    }
  }

  const sheetsMeta: Array<{ name: string; sheetPath: string }> = [];
  let fallbackIndex = 1;
  for (const sheetMatch of wbXml.matchAll(/<sheet\b([^>]*?)\/?\s*>/g)) {
    const attrs = sheetMatch[1]!;
    const name = decodeXmlEntities(
      attrs.match(/\bname="([^"]+)"/)?.[1] || `Sheet${fallbackIndex}`
    );
    const rid =
      attrs.match(/\br:id="([^"]+)"/)?.[1] ||
      attrs.match(/\bid="([^"]+)"/)?.[1];
    const resolvedPath =
      (rid ? targetByRid.get(rid) : undefined) ||
      `xl/worksheets/sheet${fallbackIndex}.xml`;
    sheetsMeta.push({ name, sheetPath: resolvedPath });
    fallbackIndex += 1;
  }

  if (sheetsMeta.length === 0) {
    const paths = archive
      .entryPaths()
      .filter(p => /^xl\/worksheets\/sheet\d+\.xml$/i.test(p))
      .sort();
    paths.forEach((p, idx) =>
      sheetsMeta.push({ name: `Sheet${idx + 1}`, sheetPath: p })
    );
  }
  return sheetsMeta;
}

export function parseXlsxPreview(buffer: Buffer): XlsxStructuredPreview {
  const archive = readArchiveSafely(buffer, 'XLSX');
  const sharedStrings = readSharedStrings(archive);
  const sheetsMeta = resolveXlsxSheetsMeta(archive);

  const sheets: XlsxSheetPreview[] = [];
  for (const meta of sheetsMeta) {
    const sheetBuf = archive.read(meta.sheetPath);
    if (!sheetBuf) continue;
    const xml = sheetBuf.toString('utf8');
    const cells: Record<string, XlsxCellPreview> = {};
    let maxRow = 1;
    let maxCol = 1;

    for (const cMatch of xml.matchAll(
      /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
    )) {
      const attrs = cMatch[1]!;
      const inner = cMatch[2] || '';
      const ref = attrs.match(/\br="([A-Za-z]+\d+)"/)?.[1]?.toUpperCase();
      if (!ref) continue;
      const parsedRef = parseCellRef(ref);
      if (parsedRef) {
        if (parsedRef.row > maxRow) maxRow = parsedRef.row;
        if (parsedRef.col > maxCol) maxCol = parsedRef.col;
      }

      const cellType = attrs.match(/\bt="([^"]+)"/)?.[1] || 'n';
      const formulaRaw = extractTagText(inner, 'f')[0];
      const formula =
        formulaRaw !== undefined && formulaRaw !== ''
          ? formulaRaw.startsWith('=')
            ? formulaRaw
            : `=${formulaRaw}`
          : null;
      const rawV = extractTagText(inner, 'v')[0];
      const inlineText = extractTagText(inner, 't').join('');

      let value = '';
      let previewType: XlsxCellPreview['type'] = 'empty';
      if (formula) {
        previewType = 'formula';
        value =
          rawV !== undefined && rawV !== '' ? rawV : inlineText || formula;
      } else if (cellType === 's' && rawV !== undefined) {
        const sstIndex = Number.parseInt(rawV, 10);
        value = Number.isFinite(sstIndex)
          ? (sharedStrings[sstIndex] ?? '')
          : '';
        previewType = 'string';
      } else if (cellType === 'inlineStr' || cellType === 'str') {
        value = inlineText || rawV || '';
        previewType = 'string';
      } else if (cellType === 'b' && rawV !== undefined) {
        value = rawV === '1' ? 'TRUE' : 'FALSE';
        previewType = 'boolean';
      } else if (rawV !== undefined && rawV !== '') {
        value = rawV;
        previewType = 'number';
      }

      cells[ref] = {
        ref,
        value,
        ...(formula ? { formula } : {}),
        type: previewType,
      };
    }

    sheets.push({
      name: meta.name,
      sheetPath: meta.sheetPath,
      rows: Math.max(maxRow, 12),
      cols: Math.max(maxCol, 8),
      cells,
    });
  }

  if (sheets.length === 0) {
    throw new DocumentConversionError(
      'XLSX workbook contains no readable worksheets.'
    );
  }
  return { sheets };
}

export function parsePptxPreview(buffer: Buffer): PptxStructuredPreview {
  const archive = readArchiveSafely(buffer, 'PPTX');
  const slidePaths = archive
    .entryPaths()
    .filter(p => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
    .sort((a, b) => {
      const na = Number.parseInt(a.match(/slide(\d+)/i)?.[1] || '0', 10);
      const nb = Number.parseInt(b.match(/slide(\d+)/i)?.[1] || '0', 10);
      return na - nb;
    });

  if (slidePaths.length === 0) {
    throw new DocumentConversionError(
      'PPTX archive contains no readable slides.'
    );
  }

  const slides: PptxSlidePreview[] = [];
  slidePaths.forEach((slidePath, idx) => {
    const raw = archive.read(slidePath);
    if (!raw) return;
    const xml = raw.toString('utf8');
    const shapes: PptxShapePreview[] = [];
    let spIdx = 0;

    for (const spMatch of xml.matchAll(/<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g)) {
      const spXml = spMatch[1]!;
      const cNvPr = spXml.match(/<p:cNvPr\b([^>]*?)\/?\s*>/);
      const id = cNvPr?.[1]?.match(/\bid="([^"]+)"/)?.[1] || `shape-${spIdx}`;
      const name = decodeXmlEntities(
        cNvPr?.[1]?.match(/\bname="([^"]+)"/)?.[1] || `Shape ${spIdx + 1}`
      );
      const text = extractTagText(spXml, 'a:t').join('').trim();
      shapes.push({
        shapeId: id,
        name,
        text,
      });
      spIdx += 1;
    }

    const titleShape =
      shapes.find(s => /title/i.test(s.name) && s.text) ??
      shapes.find(s => s.text);
    slides.push({
      slideIndex: idx + 1,
      slidePath,
      title: titleShape?.text || `Slide ${idx + 1}`,
      shapes,
    });
  });

  return { slides };
}

export async function parsePdfPreview(
  buffer: Buffer
): Promise<PdfStructuredPreview> {
  try {
    const pdfjs = await getPdfjs();
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: false,
      disableFontFace: true,
      verbosity: 0,
    });
    const pdfDoc = await loadingTask.promise;
    const pages: PdfPageMetaPreview[] = [];
    let hasTextLayer = false;

    const maxPagesToInspect = Math.min(pdfDoc.numPages, 200);
    for (let p = 1; p <= maxPagesToInspect; p++) {
      const page = await pdfDoc.getPage(p);
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      const strings = textContent.items
        .map(item =>
          'str' in item && typeof item.str === 'string' ? item.str : ''
        )
        .filter(Boolean);
      const snippet = strings.join(' ').replace(/\s+/g, ' ').trim();
      const pageHasText = snippet.length > 0;
      if (pageHasText) hasTextLayer = true;
      pages.push({
        pageNumber: p,
        width: Math.round(viewport.width),
        height: Math.round(viewport.height),
        textSnippet: snippet.slice(0, 600),
        hasText: pageHasText,
      });
    }

    const pageCount = pdfDoc.numPages;
    await pdfDoc.cleanup();
    await loadingTask.destroy();
    return {
      pageCount,
      hasTextLayer,
      pages,
    };
  } catch (error) {
    throw new DocumentConversionError(
      `Failed to parse PDF document: ${error instanceof Error ? error.message : 'Invalid PDF'}`
    );
  }
}

export function parseImagePreview(
  buffer: Buffer,
  mimeType: string
): ImageStructuredPreview {
  if (buffer.length >= 24 && buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    return {
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
      mimeType: 'image/png',
    };
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let pos = 2;
    while (pos + 9 < buffer.length) {
      if (buffer[pos] !== 0xff) break;
      const marker = buffer[pos + 1]!;
      const len = buffer.readUInt16BE(pos + 2);
      if (
        marker === 0xc0 ||
        marker === 0xc1 ||
        marker === 0xc2 ||
        marker === 0xc3
      ) {
        return {
          height: buffer.readUInt16BE(pos + 5),
          width: buffer.readUInt16BE(pos + 7),
          mimeType: 'image/jpeg',
        };
      }
      if (len < 2) break;
      pos += 2 + len;
    }
    return { width: null, height: null, mimeType: 'image/jpeg' };
  }
  if (
    buffer.length >= 30 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const chunk = buffer.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && buffer.length >= 30) {
      const w = 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16));
      const h = 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16));
      return { width: w, height: h, mimeType: 'image/webp' };
    }
    if (chunk === 'VP8 ' && buffer.length >= 30) {
      const w = buffer.readUInt16LE(26) & 0x3fff;
      const h = buffer.readUInt16LE(28) & 0x3fff;
      return { width: w, height: h, mimeType: 'image/webp' };
    }
    if (chunk === 'VP8L' && buffer.length >= 25) {
      const b0 = buffer[21]!;
      const b1 = buffer[22]!;
      const b2 = buffer[23]!;
      const b3 = buffer[24]!;
      const w = 1 + (b0 | ((b1 & 0x3f) << 8));
      const h = 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      return { width: w, height: h, mimeType: 'image/webp' };
    }
    return { width: null, height: null, mimeType: 'image/webp' };
  }

  throw new DocumentConversionError(
    `Corrupt or unsupported image payload (${mimeType}).`
  );
}

export function parseMarkdownOrHtmlPreview(
  buffer: Buffer,
  format: 'markdown' | 'html' | 'text'
): MarkdownHtmlStructuredPreview {
  const content = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const outline: Array<{ line: number; level: number; label: string }> = [];
  if (format === 'markdown') {
    content.split(/\r?\n/).forEach((line, idx) => {
      const m = line.match(/^(#{1,6})\s+(.+)$/);
      if (m) {
        outline.push({
          line: idx + 1,
          level: m[1]!.length,
          label: m[2]!.trim(),
        });
      }
    });
  } else if (format === 'html') {
    for (const m of content.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
      const label = m[2]!.replace(/<[^>]+>/g, '').trim();
      if (label) {
        const before = content.slice(0, m.index ?? 0);
        const line = before.split(/\r?\n/).length;
        outline.push({
          line,
          level: Number.parseInt(m[1]!, 10),
          label,
        });
      }
    }
  }
  return {
    content,
    outline,
    sandboxed: format === 'html',
  };
}

export async function parseDocumentPreview(
  buffer: Buffer,
  format: DocumentPreviewFormat,
  mimeType: string
): Promise<ParsedPreviewSections> {
  switch (format) {
    case 'docx':
      return { docx: parseDocxPreview(buffer) };
    case 'xlsx':
      return { xlsx: parseXlsxPreview(buffer) };
    case 'pptx':
      return { pptx: parsePptxPreview(buffer) };
    case 'pdf':
      return { pdf: await parsePdfPreview(buffer) };
    case 'image':
      return { image: parseImagePreview(buffer, mimeType) };
    case 'markdown':
      return { markdown: parseMarkdownOrHtmlPreview(buffer, 'markdown') };
    case 'html':
      return { html: parseMarkdownOrHtmlPreview(buffer, 'html') };
    default:
      return { markdown: parseMarkdownOrHtmlPreview(buffer, 'text') };
  }
}

export function computeLineDiffHunks(
  beforeText: string,
  afterText: string
): DocumentEditDiffHunk[] {
  const beforeLines = beforeText.split(/\r?\n/);
  const afterLines = afterText.split(/\r?\n/);
  const hunks: DocumentEditDiffHunk[] = [];
  const max = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < max; i++) {
    const b = beforeLines[i];
    const a = afterLines[i];
    if (b === a && b !== undefined) {
      hunks.push({ type: 'context', line: b, lineNumber: i + 1 });
    } else {
      if (b !== undefined) {
        hunks.push({ type: 'remove', line: b, lineNumber: i + 1 });
      }
      if (a !== undefined) {
        hunks.push({ type: 'add', line: a, lineNumber: i + 1 });
      }
    }
  }
  return hunks.slice(0, 120);
}

function replaceNthParagraphXml(
  docXml: string,
  paragraphIndex: number,
  updater: (pXml: string) => {
    updatedPXml: string;
    before: string;
    after: string;
  }
): { updatedXml: string; before: string; after: string } {
  const bodyMatch = docXml.match(/<w:body(?:\s[^>]*)?>/);
  const startSearch = bodyMatch?.index ?? 0;
  let cursor = startSearch;
  let currentP = 0;

  while (cursor < docXml.length) {
    const idx = docXml.indexOf('<w:p', cursor);
    if (idx < 0) break;
    const ch = docXml[idx + 4];
    if (ch !== '>' && ch !== ' ' && ch !== '/') {
      cursor = idx + 4;
      continue;
    }
    const openEnd = docXml.indexOf('>', idx);
    if (openEnd < 0) break;
    const selfClosing = docXml[openEnd - 1] === '/';
    const closeEnd = selfClosing
      ? openEnd + 1
      : (() => {
          const c = docXml.indexOf('</w:p>', openEnd);
          return c < 0 ? -1 : c + 6;
        })();
    if (closeEnd < 0) break;

    if (currentP === paragraphIndex) {
      const originalPXml = docXml.slice(idx, closeEnd);
      const { updatedPXml, before, after } = updater(originalPXml);
      return {
        updatedXml: docXml.slice(0, idx) + updatedPXml + docXml.slice(closeEnd),
        before,
        after,
      };
    }

    currentP += 1;
    cursor = closeEnd;
  }

  throw new DocumentConversionError(
    `Target DOCX paragraph #${paragraphIndex} no longer exists.`
  );
}

/** Applies a surgical text replacement to the targeted DOCX paragraph/run. */
export function applyDocxEdit(
  buffer: Buffer,
  anchor: DocumentAnchor,
  replacementText: string,
  summary: string
): AppliedDocumentEditResult {
  const preview = parseDocxPreview(buffer);
  const targetBlock =
    (anchor.blockId
      ? preview.blocks.find(b => b.id === anchor.blockId)
      : undefined) ??
    (anchor.quote
      ? preview.blocks.find(b => b.text.includes(anchor.quote!))
      : undefined);

  if (!targetBlock || targetBlock.paragraphIndex === undefined) {
    throw new DocumentConversionError(
      'Unable to locate targeted DOCX paragraph for edit.'
    );
  }

  const archive = readArchiveSafely(buffer, 'DOCX');
  const entries = archive.readAllEntries();
  const docXml = entries.get('word/document.xml')?.toString('utf8');
  if (!docXml) {
    throw new DocumentConversionError('Missing word/document.xml');
  }

  const { updatedXml, before, after } = replaceNthParagraphXml(
    docXml,
    targetBlock.paragraphIndex,
    pXml => {
      const currentText = extractTagText(pXml, 'w:t').join('');
      const nextText =
        anchor.quote && currentText.includes(anchor.quote)
          ? currentText.replace(anchor.quote, replacementText)
          : replacementText;

      const pPr = pXml.match(/<w:pPr\b[^>]*>[\s\S]*?<\/w:pPr>/)?.[0] ?? '';
      const rPr = pXml.match(/<w:rPr\b[^>]*>[\s\S]*?<\/w:rPr>/)?.[0] ?? '';
      const pOpenTag = pXml.match(/^<w:p\b[^>]*>/)?.[0] ?? '<w:p>';
      const encoded = encodeXmlEntities(nextText);
      const updatedPXml = `${pOpenTag}${pPr}<w:r>${rPr}<w:t xml:space="preserve">${encoded}</w:t></w:r></w:p>`;
      return { updatedPXml, before: currentText, after: nextText };
    }
  );

  entries.set('word/document.xml', Buffer.from(updatedXml, 'utf8'));
  const updatedBuffer = writeZipArchive(entries);

  return {
    updatedBuffer,
    updatedMimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    diff: {
      kind: 'text',
      summary,
      editIntent: 'edit_content',
      beforeText: before,
      afterText: after,
      hunks: computeLineDiffHunks(before, after),
    },
  };
}

/** Applies exact cell value/formula updates to an XLSX worksheet range. */
export function applyXlsxStructureEdit(
  buffer: Buffer,
  sheetName: string,
  ref: string,
  axis: 'row' | 'column' | 'cell',
  action: 'insert' | 'delete'
): AppliedDocumentEditResult {
  const archive = readArchiveSafely(buffer, 'XLSX');
  const sheet = resolveXlsxSheetsMeta(archive).find(
    item => item.name === sheetName
  );
  const target = parseCellRef(ref);
  const entries = archive.readAllEntries();
  const original = sheet && entries.get(sheet.sheetPath)?.toString('utf8');
  if (
    !sheet ||
    !original ||
    !target ||
    target.row > 1_048_576 ||
    target.col > 16_384
  )
    throw new DocumentConversionError('Invalid worksheet location.');
  // A structural edit must not leave dependencies pointing at shifted cells.
  if (
    /<(?:autoFilter|mergeCells|dataValidations|conditionalFormatting|tableParts|drawing|legacyDrawing|hyperlinks|extLst|cols|rowBreaks|colBreaks)\b/.test(
      original
    ) ||
    /<definedNames\b/.test(
      entries.get('xl/workbook.xml')?.toString('utf8') ?? ''
    ) ||
    [...entries].some(
      ([path, data]) =>
        /^xl\/worksheets\/[^/]+\.xml$/.test(path) &&
        /<f(?:\s|>)/.test(data.toString('utf8'))
    )
  ) {
    throw new DocumentConversionError(
      'This workbook uses references or layout features that need a spreadsheet editor to move cells safely.'
    );
  }
  const delta = action === 'insert' ? 1 : -1;
  const xml = original
    .replace(
      /<sheetData\b([^>]*?)>([\s\S]*?)<\/sheetData>/,
      (_data, attrs: string, rows: string) => {
        const editedRows = rows.replace(
          /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g,
          (_row, rowAttrs: string, cells?: string) => {
            const rowRef = rowAttrs.match(/\br="(\d+)"/);
            if (!rowRef)
              throw new DocumentConversionError(
                'Worksheet row is missing its position.'
              );
            const row = Number(rowRef[1]);
            if (axis === 'row' && action === 'delete' && row === target.row)
              return '';
            const nextRow =
              axis === 'row' && row >= target.row ? row + delta : row;
            if (nextRow > 1_048_576)
              throw new DocumentConversionError(
                'Worksheet row limit exceeded.'
              );
            const nextCells = (cells ?? '').replace(
              /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g,
              (_cell, cellAttrs: string, contents?: string) => {
                const cellRef = cellAttrs.match(/\br="([A-Z]+\d+)"/);
                const parsed = cellRef && parseCellRef(cellRef[1]!);
                if (!cellRef || !parsed)
                  throw new DocumentConversionError(
                    'Worksheet cell is missing its position.'
                  );
                const movesCol =
                  (axis === 'column' ||
                    (axis === 'cell' && row === target.row)) &&
                  parsed.col >= target.col;
                if (
                  movesCol &&
                  action === 'delete' &&
                  parsed.col === target.col
                )
                  return '';
                const col = movesCol ? parsed.col + delta : parsed.col;
                if (col > 16_384)
                  throw new DocumentConversionError(
                    'Worksheet column limit exceeded.'
                  );
                const nextAttrs = cellAttrs.replace(
                  cellRef[0],
                  `r="${indexToColLetters(col)}${nextRow}"`
                );
                return contents === undefined
                  ? `<c${nextAttrs}/>`
                  : `<c${nextAttrs}>${contents}</c>`;
              }
            );
            const nextAttrs = rowAttrs
              .replace(rowRef[0], `r="${nextRow}"`)
              .replace(/\s+spans="[^"]*"/, '');
            return `<row${nextAttrs}>${nextCells}</row>`;
          }
        );
        return `<sheetData${attrs}>${editedRows}</sheetData>`;
      }
    )
    .replace(/<dimension\b[^>]*\/>/, '');
  if (!/<sheetData\b[^>]*?(?:\/>|>[\s\S]*?<\/sheetData>)/.test(xml))
    throw new DocumentConversionError('Worksheet data is unavailable.');
  entries.set(sheet.sheetPath, Buffer.from(xml, 'utf8'));
  return {
    updatedBuffer: writeZipArchive(entries),
    updatedMimeType:
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    diff: {
      kind: 'cells',
      editIntent: 'edit_content',
      summary: `${action === 'insert' ? 'Inserted' : 'Deleted'} ${axis} at ${sheetName}!${ref}`,
    },
  };
}

export function applyXlsxRangeEdit(
  buffer: Buffer,
  anchor: DocumentAnchor,
  updates: Record<string, XlsxCellUpdateSpec>,
  summary: string
): AppliedDocumentEditResult {
  return applyXlsxSheetEdits(buffer, [[anchor.sheetName, updates]], summary);
}

export function applyXlsxSheetEdits(
  buffer: Buffer,
  changes: Iterable<[string | undefined, Record<string, XlsxCellUpdateSpec>]>,
  summary: string
): AppliedDocumentEditResult {
  const preview = parseXlsxPreview(buffer);
  const archive = readArchiveSafely(buffer, 'XLSX');
  const entries = archive.readAllEntries();
  const cellChanges: DocumentEditCellChange[] = [];
  for (const [sheetName, updates] of changes) {
    const sheet = sheetName
      ? preview.sheets.find(s => s.name === sheetName)
      : preview.sheets[0];
    if (!sheet)
      throw new DocumentConversionError('Target worksheet not found in XLSX.');
    updateXlsxWorksheet(entries, sheet, updates, cellChanges);
  }

  const beforeText = cellChanges
    .map(c => `${c.ref}: ${c.beforeFormula ?? c.beforeValue}`)
    .join('\n');
  const afterText = cellChanges
    .map(c => `${c.ref}: ${c.afterFormula ?? c.afterValue}`)
    .join('\n');

  return {
    updatedBuffer: writeZipArchive(entries),
    updatedMimeType:
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    diff: {
      kind: 'cells',
      summary,
      editIntent: 'edit_content',
      cellChanges,
      beforeText,
      afterText,
      hunks: computeLineDiffHunks(beforeText, afterText),
    },
  };
}

function updateXlsxWorksheet(
  entries: Map<string, Buffer>,
  sheet: XlsxSheetPreview,
  updates: Record<string, XlsxCellUpdateSpec>,
  cellChanges: DocumentEditCellChange[]
) {
  const sheetBuf = entries.get(sheet.sheetPath);
  if (!sheetBuf) {
    throw new DocumentConversionError(
      `Missing worksheet XML ${sheet.sheetPath}`
    );
  }
  let xml = sheetBuf.toString('utf8');

  for (const [rawRef, spec] of Object.entries(updates)) {
    const ref = rawRef.trim().toUpperCase();
    const parsedRef = parseCellRef(ref);
    if (!parsedRef) continue;

    const prevCell = sheet.cells[ref];
    const beforeValue = prevCell?.value ?? '';
    const beforeFormula = prevCell?.formula ?? null;

    let cellXml: string;
    let afterValue = '';
    let afterFormula: string | null = null;

    if (spec.formula && spec.formula.trim()) {
      const cleanFormula = spec.formula.trim().replace(/^=/, '');
      const cached =
        spec.value !== undefined && spec.value !== null
          ? String(spec.value)
          : '';
      afterFormula = `=${cleanFormula}`;
      afterValue = cached || afterFormula;
      cellXml = `<c r="${ref}"><f>${encodeXmlEntities(cleanFormula)}</f>${
        cached && Number.isFinite(Number(cached))
          ? `<v>${encodeXmlEntities(cached)}</v>`
          : ''
      }</c>`;
    } else if (
      typeof spec.value === 'number' ||
      (typeof spec.value === 'string' &&
        !spec.literalText &&
        spec.value.trim() !== '' &&
        Number.isFinite(Number(spec.value)))
    ) {
      const numStr = String(spec.value).trim();
      afterValue = numStr;
      cellXml = `<c r="${ref}"><v>${encodeXmlEntities(numStr)}</v></c>`;
    } else {
      const strVal =
        spec.value === null || spec.value === undefined
          ? ''
          : String(spec.value);
      afterValue = strVal;
      cellXml = `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${encodeXmlEntities(strVal)}</t></is></c>`;
    }

    cellChanges.push({
      sheetName: sheet.name,
      ref,
      beforeValue,
      afterValue,
      beforeFormula,
      afterFormula,
    });

    const existingCellRe = new RegExp(
      `<c\\b(?=[^>]*\\br="${ref}"(?=[\\s/>]))[^>]*?(?:/>|>[\\s\\S]*?</c>)`
    );
    if (existingCellRe.test(xml)) {
      xml = xml.replace(existingCellRe, oldCell => {
        const style = /^<c\b[^>]*?(\s+s="\d+")/.exec(oldCell)?.[1];
        return style ? cellXml.replace('<c ', `<c${style} `) : cellXml;
      });
    } else {
      const rowNum = parsedRef.row;
      const existingRowRe = new RegExp(
        `(<row\\b[^>]*\\br="${rowNum}"[^>]*(?<!/)>)([\\s\\S]*?)(</row>)`
      );
      if (existingRowRe.test(xml)) {
        xml = xml.replace(
          existingRowRe,
          (_row, open: string, cells: string, close: string) => {
            const next = [
              ...cells.matchAll(/<c\b[^>]*\br="([A-Z]+[0-9]+)"/g),
            ].find(cell => (parseCellRef(cell[1]!)?.col ?? 0) > parsedRef.col);
            const index = next?.index ?? cells.length;
            return (
              open +
              cells.slice(0, index) +
              cellXml +
              cells.slice(index) +
              close
            );
          }
        );
      } else {
        const selfClosingRowRe = new RegExp(
          `<row\\b([^>]*\\br="${rowNum}"[^>]*)/>`
        );
        if (selfClosingRowRe.test(xml)) {
          xml = xml.replace(
            selfClosingRowRe,
            (_row, attrs: string) => `<row${attrs}>${cellXml}</row>`
          );
        } else {
          const newRow = `<row r="${rowNum}">${cellXml}</row>`;
          if (/<sheetData\b[^>]*\/>/.test(xml)) {
            xml = xml.replace(
              /<sheetData\b([^>]*)\/>/,
              (_data, attrs: string) =>
                `<sheetData${attrs}>${newRow}</sheetData>`
            );
          } else {
            const next = [...xml.matchAll(/<row\b[^>]*\br="(\d+)"/g)].find(
              row => Number(row[1]) > rowNum
            );
            const index = next?.index ?? xml.indexOf('</sheetData>');
            if (index < 0)
              throw new DocumentConversionError('Missing worksheet data.');
            xml = xml.slice(0, index) + newRow + xml.slice(index);
          }
        }
      }
    }
  }

  entries.set(sheet.sheetPath, Buffer.from(xml, 'utf8'));
}

/** Applies a surgical text edit to a PPTX shape on the target slide. */
export function applyPptxEdit(
  buffer: Buffer,
  anchor: DocumentAnchor,
  replacementText: string,
  summary: string
): AppliedDocumentEditResult {
  const preview = parsePptxPreview(buffer);
  const slide =
    (anchor.slideIndex
      ? preview.slides.find(s => s.slideIndex === anchor.slideIndex)
      : preview.slides[0]) ?? preview.slides[0];
  if (!slide) {
    throw new DocumentConversionError('Target PPTX slide not found.');
  }

  const archive = readArchiveSafely(buffer, 'PPTX');
  const entries = archive.readAllEntries();
  const slideXml = entries.get(slide.slidePath)?.toString('utf8');
  if (!slideXml) {
    throw new DocumentConversionError(`Missing ${slide.slidePath}`);
  }

  let before = '';
  let after = replacementText;
  let replaced = false;

  const updatedXml = slideXml.replace(
    /<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g,
    (fullSp, innerSp: string) => {
      if (replaced) return fullSp;
      const cNvPrId = innerSp.match(/<p:cNvPr\b[^>]*\bid="([^"]+)"/)?.[1];
      const spText = extractTagText(innerSp, 'a:t').join('');
      const matchById = anchor.shapeId && cNvPrId === anchor.shapeId;
      const matchByQuote =
        !anchor.shapeId && anchor.quote && spText.includes(anchor.quote);
      if (!matchById && !matchByQuote) return fullSp;

      replaced = true;
      before = spText;
      after =
        anchor.quote && spText.includes(anchor.quote)
          ? spText.replace(anchor.quote, replacementText)
          : replacementText;

      const rPr = innerSp.match(/<a:rPr\b[^>]*>[\s\S]*?<\/a:rPr>/)?.[0] ?? '';
      const txUpdated = fullSp.replace(
        /<p:txBody\b[^>]*>[\s\S]*?<\/p:txBody>/,
        `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r>${rPr}<a:t>${encodeXmlEntities(after)}</a:t></a:r></a:p></p:txBody>`
      );
      return txUpdated;
    }
  );

  if (!replaced) {
    throw new DocumentConversionError(
      `Unable to find target shape on slide ${slide.slideIndex}.`
    );
  }

  entries.set(slide.slidePath, Buffer.from(updatedXml, 'utf8'));
  const updatedBuffer = writeZipArchive(entries);

  return {
    updatedBuffer,
    updatedMimeType:
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    diff: {
      kind: 'text',
      summary,
      editIntent: 'edit_content',
      beforeText: before,
      afterText: after,
      hunks: computeLineDiffHunks(before, after),
    },
  };
}

/** Applies a line or quote patch to Markdown or HTML source text. */
export function applyMarkdownOrHtmlEdit(
  buffer: Buffer,
  anchor: DocumentAnchor,
  replacementText: string,
  format: 'markdown' | 'html' | 'text',
  mimeType: string,
  summary: string
): AppliedDocumentEditResult {
  const original = buffer.toString('utf8').replace(/^\uFEFF/, '');
  let before = anchor.quote ?? '';
  let updated = original;

  if (anchor.quote && original.includes(anchor.quote)) {
    const pattern = anchor.prefix
      ? `${anchor.prefix}${anchor.quote}${anchor.suffix ?? ''}`
      : anchor.quote;
    if (anchor.prefix && original.includes(pattern)) {
      updated = original.replace(
        pattern,
        `${anchor.prefix}${replacementText}${anchor.suffix ?? ''}`
      );
    } else {
      updated = original.replace(anchor.quote, replacementText);
    }
  } else if (typeof anchor.startLine === 'number' && anchor.startLine >= 1) {
    const lines = original.split(/\r?\n/);
    const endLine = Math.max(
      anchor.startLine,
      anchor.endLine ?? anchor.startLine
    );
    before = lines.slice(anchor.startLine - 1, endLine).join('\n');
    const nextLines = [
      ...lines.slice(0, anchor.startLine - 1),
      ...replacementText.split(/\r?\n/),
      ...lines.slice(endLine),
    ];
    updated = nextLines.join('\n');
  } else {
    throw new DocumentConversionError(
      'Unable to match selected range cleanly inside document source.'
    );
  }

  return {
    updatedBuffer: Buffer.from(updated, 'utf8'),
    updatedMimeType:
      mimeType || (format === 'html' ? 'text/html' : 'text/markdown'),
    diff: {
      kind: 'text',
      summary,
      editIntent: 'edit_content',
      beforeText: before,
      afterText: replacementText,
      hunks: computeLineDiffHunks(before, replacementText),
    },
  };
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcVal = crc32(Buffer.concat([typeBuf, data])) >>> 0;
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crcVal, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Pure-Node RGBA region composite for RGBA/RGB PNG files so AI content edits
 * can produce genuine modified PNG revision bytes without native C++ addons.
 */
function compositeRegionIntoPng(
  buffer: Buffer,
  anchor: DocumentAnchor
): Buffer {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    return buffer;
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  const idatChunks: Buffer[] = [];

  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR' && data.length >= 13) {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }

  if (
    width <= 0 ||
    height <= 0 ||
    width * height > 4_000_000 ||
    bitDepth !== 8 ||
    (colorType !== 6 && colorType !== 2)
  ) {
    return buffer;
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const pixels = Buffer.alloc(height * stride);

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[srcRow + x]!;
      const left = x >= bpp ? pixels[dstRow + x - bpp]! : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x]! : 0;
      const upLeft =
        y > 0 && x >= bpp ? pixels[(y - 1) * stride + x - bpp]! : 0;
      let decoded = val;
      if (filter === 1) decoded = (val + left) & 0xff;
      else if (filter === 2) decoded = (val + up) & 0xff;
      else if (filter === 3)
        decoded = (val + Math.floor((left + up) / 2)) & 0xff;
      else if (filter === 4)
        decoded = (val + paethPredictor(left, up, upLeft)) & 0xff;
      pixels[dstRow + x] = decoded;
    }
  }

  const rect =
    anchor.rect ??
    (() => {
      const pts = anchor.polygon ?? [];
      if (pts.length === 0) return { x: 0.1, y: 0.1, w: 0.3, h: 0.3 };
      const xs = pts.map(p => p[0]);
      const ys = pts.map(p => p[1]);
      const minX = Math.max(0, Math.min(...xs));
      const minY = Math.max(0, Math.min(...ys));
      return {
        x: minX,
        y: minY,
        w: Math.min(1 - minX, Math.max(...xs) - minX),
        h: Math.min(1 - minY, Math.max(...ys) - minY),
      };
    })();

  const x0 = Math.max(0, Math.min(width - 1, Math.floor(rect.x * width)));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(rect.y * height)));
  const x1 = Math.max(
    x0 + 1,
    Math.min(width, Math.ceil((rect.x + rect.w) * width))
  );
  const y1 = Math.max(
    y0 + 1,
    Math.min(height, Math.ceil((rect.y + rect.h) * height))
  );

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = y * stride + x * bpp;
      const isBorder = x <= x0 + 1 || x >= x1 - 2 || y <= y0 + 1 || y >= y1 - 2;
      if (isBorder) {
        // Accent border #2563EB (37, 99, 235)
        pixels[idx] = 37;
        pixels[idx + 1] = 99;
        pixels[idx + 2] = 235;
      } else {
        // Soft blue editorial tint indicating applied visual content revision
        pixels[idx] = Math.round(pixels[idx]! * 0.65 + 37 * 0.35);
        pixels[idx + 1] = Math.round(pixels[idx + 1]! * 0.65 + 99 * 0.35);
        pixels[idx + 2] = Math.round(pixels[idx + 2]! * 0.65 + 235 * 0.35);
      }
      if (bpp === 4 && pixels[idx + 3]! < 200) pixels[idx + 3] = 220;
    }
  }

  const encodedRows = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    encodedRows[y * (stride + 1)] = 0;
    pixels.copy(
      encodedRows,
      y * (stride + 1) + 1,
      y * stride,
      (y + 1) * stride
    );
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    PNG_MAGIC,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(encodedRows)),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function applyImageEdit(
  buffer: Buffer,
  mimeType: string,
  anchor: DocumentAnchor,
  instructionText: string,
  options: {
    editIntent: DocumentEditIntent;
    summary: string;
    editedBytes?: Buffer;
    editedMimeType?: string;
  }
): AppliedDocumentEditResult {
  if (options.editIntent === 'annotate') {
    return {
      updatedBuffer: buffer,
      updatedMimeType: mimeType,
      diff: {
        kind: 'annotation',
        summary: options.summary,
        editIntent: 'annotate',
        beforeText: anchor.label || anchor.w3cSelector?.value || 'Image region',
        afterText: instructionText,
      },
    };
  }

  const updatedBuffer =
    options.editedBytes && options.editedBytes.length > 0
      ? options.editedBytes
      : mimeType === 'image/png'
        ? compositeRegionIntoPng(buffer, anchor)
        : buffer;

  return {
    updatedBuffer,
    updatedMimeType: options.editedMimeType || mimeType,
    diff: {
      kind: 'image',
      summary: options.summary,
      editIntent: 'edit_content',
      beforeText:
        anchor.label || anchor.w3cSelector?.value || 'Selected image region',
      afterText: instructionText,
    },
  };
}

/**
 * Deterministic, conservative re-anchoring between an earlier document revision
 * and a newer revision. Never guesses when ambiguous or modified.
 */
export function tryReanchor(
  anchor: DocumentAnchor,
  format: DocumentPreviewFormat,
  _basePreview: ParsedPreviewSections,
  latestPreview: ParsedPreviewSections
): ReanchorEvaluation {
  if (format === 'docx') {
    const blocks = latestPreview.docx?.blocks ?? [];
    const byId = anchor.blockId
      ? blocks.find(b => b.id === anchor.blockId)
      : undefined;

    if (byId) {
      if (!anchor.quote || byId.text.includes(anchor.quote)) {
        return { status: 'attached', anchor };
      }
    }

    if (anchor.quote) {
      const exactMatches = blocks.filter(b => b.text.includes(anchor.quote!));
      const contextMatches =
        anchor.prefix || anchor.suffix
          ? exactMatches.filter(b =>
              b.text.includes(
                `${anchor.prefix ?? ''}${anchor.quote!}${anchor.suffix ?? ''}`
              )
            )
          : exactMatches;
      const candidates =
        contextMatches.length > 0 ? contextMatches : exactMatches;
      if (candidates.length === 1) {
        return {
          status: 'reanchored',
          anchor: {
            ...anchor,
            blockId: candidates[0]!.id,
          },
        };
      }
    }

    return {
      status: 'conflict',
      anchor,
      reason:
        'The anchored DOCX paragraph or text span changed concurrently or appears in multiple ambiguous locations. Please re-select the region.',
    };
  }

  if (format === 'xlsx') {
    const sheets = latestPreview.xlsx?.sheets ?? [];
    const sheet = anchor.sheetName
      ? sheets.find(s => s.name === anchor.sheetName)
      : sheets[0];
    if (!sheet) {
      return {
        status: 'conflict',
        anchor,
        reason: `Worksheet "${anchor.sheetName || ''}" no longer exists in the latest revision.`,
      };
    }
    const snapshot = anchor.cellSnapshot ?? {};
    for (const [ref, expected] of Object.entries(snapshot)) {
      const latestCell = sheet.cells[ref];
      const latestVal = latestCell?.value ?? '';
      const latestFormula = latestCell?.formula ?? null;
      if (
        latestVal !== expected.value ||
        (latestFormula ?? null) !== (expected.formula ?? null)
      ) {
        return {
          status: 'conflict',
          anchor,
          reason: `Cell ${sheet.name}!${ref} was modified in a newer revision (${expected.formula ?? expected.value} → ${latestFormula ?? latestVal}). Please re-select the range.`,
        };
      }
    }
    return { status: 'attached', anchor };
  }

  if (format === 'pptx') {
    const slides = latestPreview.pptx?.slides ?? [];
    const slide = anchor.slideIndex
      ? slides.find(s => s.slideIndex === anchor.slideIndex)
      : slides[0];
    if (!slide) {
      return {
        status: 'conflict',
        anchor,
        reason: `Slide ${anchor.slideIndex ?? 1} no longer exists in the latest revision.`,
      };
    }
    if (anchor.shapeId) {
      const shape = slide.shapes.find(s => s.shapeId === anchor.shapeId);
      if (shape && (!anchor.quote || shape.text.includes(anchor.quote))) {
        return { status: 'attached', anchor };
      }
    }
    if (anchor.quote) {
      const matches = slide.shapes.filter(s => s.text.includes(anchor.quote!));
      if (matches.length === 1) {
        return {
          status: 'reanchored',
          anchor: { ...anchor, shapeId: matches[0]!.shapeId },
        };
      }
    }
    return {
      status: 'conflict',
      anchor,
      reason:
        'The anchored PPTX shape was modified in a newer revision. Please re-select the target shape.',
    };
  }

  if (format === 'image') {
    return { status: 'attached', anchor };
  }

  if (format === 'pdf') {
    const pageNum = anchor.page ?? 1;
    const pages = latestPreview.pdf?.pages ?? [];
    const page = pages.find(p => p.pageNumber === pageNum);
    if (!page) {
      return {
        status: 'conflict',
        anchor,
        reason: `PDF page ${pageNum} is no longer present in the latest revision.`,
      };
    }
    if (anchor.quote && !page.textSnippet.includes(anchor.quote)) {
      const matches = pages.filter(p => p.textSnippet.includes(anchor.quote!));
      if (matches.length === 1) {
        return {
          status: 'reanchored',
          anchor: { ...anchor, page: matches[0]!.pageNumber },
        };
      }
      return {
        status: 'conflict',
        anchor,
        reason:
          'The anchored PDF text changed in a newer revision. Please re-select the text or region.',
      };
    }
    return { status: 'attached', anchor };
  }

  // Markdown / HTML / text
  const content =
    format === 'html'
      ? (latestPreview.html?.content ?? '')
      : (latestPreview.markdown?.content ?? '');
  const lines = content.split(/\r?\n/);
  if (
    anchor.quote &&
    typeof anchor.startLine === 'number' &&
    anchor.startLine >= 1
  ) {
    const endLine = Math.max(
      anchor.startLine,
      anchor.endLine ?? anchor.startLine
    );
    const slice = lines.slice(anchor.startLine - 1, endLine).join('\n');
    if (slice.includes(anchor.quote)) {
      return { status: 'attached', anchor };
    }
  }
  if (anchor.quote) {
    const matchingLines: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]!.includes(anchor.quote)) matchingLines.push(i + 1);
    }
    if (matchingLines.length === 1) {
      return {
        status: 'reanchored',
        anchor: {
          ...anchor,
          startLine: matchingLines[0]!,
          endLine: matchingLines[0]!,
        },
      };
    }
  }

  return {
    status: 'conflict',
    anchor,
    reason:
      'The anchored source text was modified in a newer revision. Please re-select the target span.',
  };
}
