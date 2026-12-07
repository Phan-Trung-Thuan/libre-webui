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

import { access, readFile } from 'node:fs/promises';
import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, rgb, StandardFonts, type PDFFont } from 'pdf-lib';
import { writeZipArchive } from '../utils/zipArchive.js';
import { resolveDocumentFileType } from '../utils/documentExtraction.js';

const REGULAR_FONT_CANDIDATES = [
  '/usr/share/fonts/ttf-dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  'C:\\Windows\\Fonts\\arial.ttf',
  'C:\\Windows\\Fonts\\segoeui.ttf',
  '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
  '/Library/Fonts/Arial.ttf',
];

const BOLD_FONT_CANDIDATES = [
  '/usr/share/fonts/ttf-dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  'C:\\Windows\\Fonts\\arialbd.ttf',
  'C:\\Windows\\Fonts\\segoeuib.ttf',
  '/Library/Fonts/Arial Bold.ttf',
];

let cachedRegularFont: Uint8Array | null | undefined;
let cachedBoldFont: Uint8Array | null | undefined;

async function readFirstExistingFont(
  paths: readonly string[]
): Promise<Uint8Array | null> {
  for (const candidate of paths) {
    try {
      await access(candidate);
      const data = await readFile(candidate);
      return new Uint8Array(data);
    } catch {
      // Try next system font candidate
    }
  }
  return null;
}

export async function loadUnicodePdfFontBytes(): Promise<Uint8Array | null> {
  if (cachedRegularFont !== undefined) {
    return cachedRegularFont;
  }
  cachedRegularFont = await readFirstExistingFont(REGULAR_FONT_CANDIDATES);
  return cachedRegularFont;
}

export async function loadUnicodePdfBoldFontBytes(): Promise<Uint8Array | null> {
  if (cachedBoldFont !== undefined) {
    return cachedBoldFont;
  }
  cachedBoldFont = await readFirstExistingFont(BOLD_FONT_CANDIDATES);
  return cachedBoldFont;
}

function stripControlChars(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (ch === '\n' || ch === '\t' || (code >= 0x20 && code !== 0x7f)) {
      out += ch;
    }
  }
  return out;
}

export function sanitizeTextForPdfFont(
  text: string,
  hasUnicodeFont: boolean
): string {
  const cleaned = stripControlChars(text);
  if (hasUnicodeFont) return cleaned;
  // Standard PDF WinAnsi fonts reject Vietnamese diacritics outside Latin-1;
  // strip combining marks so generation never throws on bare hosts without TTFs.
  return cleaned
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^\x20-\xff]/g, '?');
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function renderDocxRuns(text: string): string {
  const segments = text.split(/(\*\*[^*]+\*\*)/g).filter(Boolean);
  if (segments.length === 0) {
    return '<w:r><w:t xml:space="preserve"></w:t></w:r>';
  }
  return segments
    .map(seg => {
      if (seg.startsWith('**') && seg.endsWith('**') && seg.length > 4) {
        return `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${xmlEscape(seg.slice(2, -2))}</w:t></w:r>`;
      }
      return `<w:r><w:t xml:space="preserve">${xmlEscape(seg)}</w:t></w:r>`;
    })
    .join('');
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map(cell => cell.trim());
}

function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitMarkdownTableRow(trimmed);
  return cells.length > 0 && cells.every(c => /^:?-{2,}:?$/.test(c));
}

export function buildDocxFromMarkdown(title: string, markdown: string): Buffer {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const bodyBlocks: string[] = [];

  if (title.trim()) {
    bodyBlocks.push(
      `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>${renderDocxRuns(title.trim())}</w:p>`
    );
  }

  let idx = 0;
  while (idx < lines.length) {
    const rawLine = lines[idx]!;
    const trimmed = rawLine.trim();

    if (!trimmed) {
      idx += 1;
      continue;
    }

    // Markdown pipe table block
    if (
      trimmed.includes('|') &&
      idx + 1 < lines.length &&
      isMarkdownTableSeparator(lines[idx + 1]!)
    ) {
      const headerCells = splitMarkdownTableRow(trimmed);
      const rows: string[][] = [headerCells];
      idx += 2;
      while (idx < lines.length && lines[idx]!.trim().includes('|')) {
        rows.push(splitMarkdownTableRow(lines[idx]!));
        idx += 1;
      }
      const rowsXml = rows
        .map((row, rowIndex) => {
          const cellsXml = row
            .map(cell => {
              const shd =
                rowIndex === 0
                  ? '<w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="E8EEF5"/></w:tcPr>'
                  : '';
              const textRuns =
                rowIndex === 0
                  ? `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${xmlEscape(cell)}</w:t></w:r>`
                  : renderDocxRuns(cell);
              return `<w:tc>${shd}<w:p>${textRuns}</w:p></w:tc>`;
            })
            .join('');
          return `<w:tr>${cellsXml}</w:tr>`;
        })
        .join('');
      bodyBlocks.push(
        `<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="CCCCCC"/><w:left w:val="single" w:sz="4" w:space="0" w:color="CCCCCC"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="CCCCCC"/><w:right w:val="single" w:sz="4" w:space="0" w:color="CCCCCC"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="DDDDDD"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="DDDDDD"/></w:tblBorders></w:tblPr>${rowsXml}</w:tbl>`
      );
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      bodyBlocks.push(
        `<w:p><w:pPr><w:pStyle w:val="Heading${level}"/></w:pPr>${renderDocxRuns(headingMatch[2]!)}</w:p>`
      );
      idx += 1;
      continue;
    }

    const bulletMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (bulletMatch) {
      bodyBlocks.push(`<w:p>${renderDocxRuns(`• ${bulletMatch[1]!}`)}</w:p>`);
      idx += 1;
      continue;
    }

    bodyBlocks.push(`<w:p>${renderDocxRuns(trimmed)}</w:p>`);
    idx += 1;
  }

  if (bodyBlocks.length === 0) {
    bodyBlocks.push('<w:p><w:r><w:t></w:t></w:r></w:p>');
  }

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:rPr><w:b/><w:sz w:val="32"/><w:color w:val="1E3A5F"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
    <w:rPr><w:b/><w:sz w:val="26"/><w:color w:val="1E3A5F"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:basedOn w:val="Normal"/>
    <w:rPr><w:b/><w:sz w:val="24"/></w:rPr>
  </w:style>
</w:styles>`;

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${bodyBlocks.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body>
</w:document>`;

  return writeZipArchive([
    { path: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { path: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8') },
    {
      path: 'word/_rels/document.xml.rels',
      data: Buffer.from(docRelsXml, 'utf8'),
    },
    { path: 'word/styles.xml', data: Buffer.from(stylesXml, 'utf8') },
    { path: 'word/document.xml', data: Buffer.from(documentXml, 'utf8') },
  ]);
}

function wrapLines(
  text: string,
  font: PDFFont,
  fontSize: number,
  maxWidth: number
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const lines: string[] = [];
  let current = words[0]!;
  for (let i = 1; i < words.length; i++) {
    const candidate = `${current} ${words[i]!}`;
    if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i]!;
    }
  }
  lines.push(current);
  return lines;
}

export async function buildPdfFromMarkdown(
  title: string,
  markdown: string
): Promise<Buffer> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);

  const [regularBytes, boldBytes] = await Promise.all([
    loadUnicodePdfFontBytes(),
    loadUnicodePdfBoldFontBytes(),
  ]);

  const hasUnicodeFont = Boolean(regularBytes);
  const regularFont = regularBytes
    ? await pdfDoc.embedFont(regularBytes, { subset: true })
    : await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = boldBytes
    ? await pdfDoc.embedFont(boldBytes, { subset: true })
    : regularBytes
      ? regularFont
      : await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const pageWidth = 595.28; // A4 pt
  const pageHeight = 841.89;
  const margin = 52;
  const contentWidth = pageWidth - margin * 2;

  let page = pdfDoc.addPage([pageWidth, pageHeight]);
  let cursorY = pageHeight - margin;

  const ensureSpace = (needed: number) => {
    if (cursorY - needed < margin) {
      page = pdfDoc.addPage([pageWidth, pageHeight]);
      cursorY = pageHeight - margin;
    }
  };

  const drawTextBlock = (
    rawText: string,
    opts: {
      size: number;
      font: PDFFont;
      lineGap?: number;
      indent?: number;
      spaceAfter?: number;
      color?: ReturnType<typeof rgb>;
    }
  ) => {
    const safeText = sanitizeTextForPdfFont(rawText, hasUnicodeFont);
    const indent = opts.indent ?? 0;
    const lineHeight = opts.size * (opts.lineGap ?? 1.4);
    const wrapped = wrapLines(
      safeText,
      opts.font,
      opts.size,
      contentWidth - indent
    );
    for (const line of wrapped) {
      ensureSpace(lineHeight);
      page.drawText(line, {
        x: margin + indent,
        y: cursorY - opts.size,
        size: opts.size,
        font: opts.font,
        color: opts.color ?? rgb(0.1, 0.12, 0.16),
      });
      cursorY -= lineHeight;
    }
    cursorY -= opts.spaceAfter ?? 4;
  };

  if (title.trim()) {
    drawTextBlock(title.trim(), {
      size: 18,
      font: boldFont,
      spaceAfter: 10,
      color: rgb(0.12, 0.23, 0.37),
    });
  }

  for (const rawLine of markdown.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      cursorY -= 6;
      continue;
    }
    if (/^[-|:\s]+$/.test(trimmed)) {
      continue;
    }
    const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1]!.length;
      const size = level === 1 ? 15 : level === 2 ? 13 : 11.5;
      drawTextBlock(hMatch[2]!.replace(/\*\*/g, ''), {
        size,
        font: boldFont,
        spaceAfter: 6,
        color: rgb(0.12, 0.23, 0.37),
      });
      continue;
    }
    const bulletMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (bulletMatch) {
      const clean = bulletMatch[1]!.replace(/\*\*/g, '');
      drawTextBlock(`- ${clean}`, {
        size: 11,
        font: regularFont,
        indent: 12,
        spaceAfter: 4,
      });
      continue;
    }
    const normalizedRow = trimmed.includes('|')
      ? splitMarkdownTableRow(trimmed).join('   |   ')
      : trimmed;
    drawTextBlock(normalizedRow.replace(/\*\*/g, ''), {
      size: 11,
      font: regularFont,
      spaceAfter: 5,
    });
  }

  return Buffer.from(await pdfDoc.save());
}

function indexToColLetters(index: number): string {
  let n = index;
  let out = '';
  while (n >= 0) {
    out = String.fromCharCode((n % 26) + 65) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

export function buildXlsxFromContent(title: string, content: string): Buffer {
  const rawLines = content
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);

  const rows: string[][] = [];
  for (const line of rawLines) {
    if (isMarkdownTableSeparator(line)) continue;
    if (line.includes('|')) {
      rows.push(splitMarkdownTableRow(line));
    } else if (line.includes('\t')) {
      rows.push(line.split('\t').map(c => c.trim()));
    } else if (line.includes(',')) {
      rows.push(line.split(',').map(c => c.trim()));
    } else {
      rows.push([line]);
    }
  }
  if (rows.length === 0) {
    rows.push([title.trim() || 'Sheet1']);
  }

  const sheetRowsXml = rows
    .map((cols, rIdx) => {
      const rowNum = rIdx + 1;
      const cellsXml = cols
        .map((val, cIdx) => {
          const ref = `${indexToColLetters(cIdx)}${rowNum}`;
          const num = Number(val);
          if (val !== '' && !Number.isNaN(num) && /^-?\d+(\.\d+)?$/.test(val)) {
            return `<c r="${ref}"><v>${num}</v></c>`;
          }
          return `<c r="${ref}" t="inlineStr"><is><t>${xmlEscape(val)}</t></is></c>`;
        })
        .join('');
      return `<row r="${rowNum}">${cellsXml}</row>`;
    })
    .join('');

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="${xmlEscape((title.trim() || 'Sheet1').slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets>
</workbook>`;

  const wbRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`;

  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${sheetRowsXml}</sheetData>
</worksheet>`;

  return writeZipArchive([
    { path: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { path: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8') },
    { path: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    {
      path: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(wbRelsXml, 'utf8'),
    },
    { path: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet1Xml, 'utf8') },
  ]);
}

function normalizeFormat(
  filename: string,
  explicitFormat?: string
): 'docx' | 'pdf' | 'xlsx' | 'md' | 'html' | 'txt' {
  const raw = (explicitFormat || '').trim().toLowerCase().replace(/^\./, '');
  const ext = (
    raw || (filename.includes('.') ? filename.split('.').pop() || '' : '')
  )
    .trim()
    .toLowerCase();
  if (ext === 'doc' || ext === 'docx') return 'docx';
  if (ext === 'pdf') return 'pdf';
  if (ext === 'xls' || ext === 'xlsx' || ext === 'csv') return 'xlsx';
  if (ext === 'html' || ext === 'htm') return 'html';
  if (ext === 'txt') return 'txt';
  if (ext === 'md' || ext === 'markdown') return 'md';
  return 'docx';
}

export async function generateDocumentBuffer(params: {
  filename: string;
  format?: string;
  title?: string;
  content: string;
}): Promise<{ filename: string; mimeType: string; buffer: Buffer }> {
  const extension = (params.format || params.filename.split('.').pop() || '')
    .trim()
    .toLowerCase();
  const textFilename = `${params.filename.replace(/\.[^.]+$/, '')}.${extension}`;
  if (
    /^[a-z0-9]+$/.test(extension) &&
    (extension === 'csv' ||
      extension === 'tsv' ||
      resolveDocumentFileType(textFilename, '') === 'code')
  ) {
    return {
      filename: textFilename,
      mimeType:
        extension === 'csv'
          ? 'text/csv'
          : extension === 'tsv'
            ? 'text/tab-separated-values'
            : 'text/plain',
      buffer: Buffer.from(params.content, 'utf8'),
    };
  }
  const fmt = normalizeFormat(params.filename, params.format);
  const rawBase = params.filename.trim() || params.title?.trim() || 'document';
  const strippedBase = rawBase.replace(
    /\.(docx?|pdf|xlsx?|csv|md|markdown|html?|txt)$/i,
    ''
  );
  const title = params.title?.trim() || strippedBase;

  switch (fmt) {
    case 'docx':
      return {
        filename: `${strippedBase}.docx`,
        mimeType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        buffer: buildDocxFromMarkdown(title, params.content),
      };
    case 'pdf':
      return {
        filename: `${strippedBase}.pdf`,
        mimeType: 'application/pdf',
        buffer: await buildPdfFromMarkdown(title, params.content),
      };
    case 'xlsx':
      return {
        filename: `${strippedBase}.xlsx`,
        mimeType:
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        buffer: buildXlsxFromContent(title, params.content),
      };
    case 'html': {
      const htmlBody = params.content.includes('<html')
        ? params.content
        : `<!doctype html><html><head><meta charset="utf-8"><title>${xmlEscape(title)}</title></head><body><h1>${xmlEscape(title)}</h1><pre style="font-family:sans-serif;white-space:pre-wrap">${xmlEscape(params.content)}</pre></body></html>`;
      return {
        filename: `${strippedBase}.html`,
        mimeType: 'text/html',
        buffer: Buffer.from(htmlBody, 'utf8'),
      };
    }
    case 'txt':
      return {
        filename: `${strippedBase}.txt`,
        mimeType: 'text/plain',
        buffer: Buffer.from(params.content, 'utf8'),
      };
    case 'md':
    default:
      return {
        filename: `${strippedBase}.md`,
        mimeType: 'text/markdown',
        buffer: Buffer.from(params.content, 'utf8'),
      };
  }
}
