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
import crypto, { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import express from 'express';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);
const dataDir = await mkdtemp(path.join(os.tmpdir(), 'libre-doc-review-'));
process.env.DATA_DIR = dataDir;
process.env.JWT_SECRET = 'document-review-test-jwt-secret-long-enough';
process.env.ENCRYPTION_KEY ||= '7'.repeat(64);

const distModule = relativePath =>
  import(
    pathToFileURL(path.join(repoRoot, 'backend', 'dist', relativePath)).href
  );

const { encryptionService } = await distModule('services/encryptionService.js');
const persistenceModule = await distModule('persistence/index.js');
const applicationPersistence = await persistenceModule.initializePersistence({
  dialect: 'sqlite',
  emailCodec: encryptionService,
  env: process.env,
});
const platformStorageModule = await distModule(
  'platform/storage/platformStorageRuntime.js'
);
await platformStorageModule.initializePlatformStorageRuntime({
  persistence: applicationPersistence,
  cipher: encryptionService,
  env: process.env,
});

const [
  { getDatabase },
  { authService },
  { default: documentReviewRouter },
  grantService,
  { default: storageService },
  { getPlatformStorageRuntime },
  { initializeCoordinator },
  { writeZipArchive },
  { _setTestAiEditResponderForTests },
  { parseDocxPreview, parseXlsxPreview },
] = await Promise.all([
  distModule('db.js'),
  distModule('services/authService.js'),
  distModule('routes/documentReview.js'),
  distModule('services/resourceGrantService.js'),
  distModule('storage.js'),
  distModule('platform/storage/index.js'),
  distModule('platform/coordination/service.js'),
  distModule('utils/zipArchive.js'),
  distModule('services/documentReviewService.js'),
  distModule('services/documentEditEngine.js'),
]);

await initializeCoordinator();
const jobsModule = await distModule('platform/jobs/index.js');
jobsModule.initializeDurableJobRuntime({
  role: 'embedded',
  runWorker: false,
  handlers: new Map(),
  env: process.env,
});

const database = getDatabase();
const now = Date.now();
const createUser = id => {
  database
    .prepare(
      `INSERT INTO users
         (id, username, email, password_hash, role, account_status, avatar,
          created_at, updated_at)
       VALUES (?, ?, NULL, 'unused', 'user', 'active', NULL, ?, ?)`
    )
    .run(id, id, now, now);
  return authService.generateToken({
    id,
    username: id,
    email: null,
    role: 'user',
    status: 'active',
    avatar: null,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  });
};

const OWNER = 'review-owner';
const READER = 'review-reader';
const WRITER = 'review-writer';
const STRANGER = 'review-stranger';

const ownerToken = createUser(OWNER);
const readerToken = createUser(READER);
const writerToken = createUser(WRITER);
const strangerToken = createUser(STRANGER);
const ownerActor = { userId: OWNER, role: 'user' };

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api/document-review', documentReviewRouter);
const server = createServer(app);
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const { port } = server.address();

const apiCall = async (token, method, reqPath, body, headers) => {
  const res = await fetch(
    `http://127.0.0.1:${port}/api/document-review${reqPath}`,
    {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }
  );
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json, headers: res.headers };
};

const seedDocument = async ({
  ownerId = OWNER,
  filename,
  fileType,
  mimeType,
  buffer,
  extractedText = '',
  collectionId,
}) => {
  const docId = randomUUID();
  const doc = {
    id: docId,
    filename,
    content: extractedText,
    fileType,
    size: buffer.length,
    ...(collectionId ? { collectionId } : {}),
    uploadedAt: Date.now(),
    createdAt: Date.now(),
    metadata: { processingStatus: 'ready' },
  };
  const platform = getPlatformStorageRuntime();
  const blob = await platform.blobStore.put({
    ownerUserId: ownerId,
    purpose: 'document.source',
    contentType: mimeType,
    originalFilename: filename,
    expectedSize: buffer.length,
    metadata: { resourceType: 'document', resourceId: docId },
    source: Readable.from([buffer]),
  });
  await storageService.saveDocument(doc, ownerId);
  await platform.blobReferences.attach({
    blobId: blob.id,
    ownerUserId: ownerId,
    resourceType: 'document',
    resourceId: docId,
    purpose: 'document.source',
    createdAt: Date.now(),
  });
  return docId;
};

function buildDocxFixture(paragraphs) {
  const pXml = paragraphs
    .map(p =>
      p.heading
        ? `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${p.text}</w:t></w:r></w:p>`
        : `<w:p><w:r><w:t>${p.text}</w:t></w:r></w:p>`
    )
    .join('');
  return writeZipArchive([
    {
      path: '[Content_Types].xml',
      data: Buffer.from(
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        'utf8'
      ),
    },
    {
      path: 'word/document.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${pXml}<w:sectPr/></w:body></w:document>`,
        'utf8'
      ),
    },
  ]);
}

function buildXlsxFixture() {
  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">
      <si><t>Line Item</t></si>
      <si><t>Cost</t></si>
      <si><t>Compute</t></si>
      <si><t>Storage</t></si>
    </sst>`;
  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
        <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>100</v></c></row>
        <row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>200</v></c></row>
        <row r="4"><c r="A4" t="str"><v>Total</v></c><c r="B4"><f>SUM(B2:B3)</f><v>300</v></c></row>
      </sheetData>
    </worksheet>`;
  const sheet2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
      <sheetData>
        <row r="1"><c r="A1" t="str"><v>Summary OK</v></c></row>
      </sheetData>
    </worksheet>`;
  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
      <sheets>
        <sheet name="Budget" sheetId="1" r:id="rId1"/>
        <sheet name="Summary" sheetId="2" r:id="rId2"/>
      </sheets>
    </workbook>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
    </Relationships>`;
  return writeZipArchive([
    { path: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { path: 'xl/_rels/workbook.xml.rels', data: Buffer.from(relsXml, 'utf8') },
    {
      path: 'xl/sharedStrings.xml',
      data: Buffer.from(sharedStringsXml, 'utf8'),
    },
    { path: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet1Xml, 'utf8') },
    { path: 'xl/worksheets/sheet2.xml', data: Buffer.from(sheet2Xml, 'utf8') },
  ]);
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcVal = crc32(Buffer.concat([typeBuf, data])) >>> 0;
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crcVal, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeSolidPng(width, height, r = 200, g = 210, b = 220) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowSize = 1 + width * 4;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y++) {
    const off = y * rowSize;
    raw[off] = 0;
    for (let x = 0; x < width; x++) {
      raw[off + 1 + x * 4] = r;
      raw[off + 1 + x * 4 + 1] = g;
      raw[off + 1 + x * 4 + 2] = b;
      raw[off + 1 + x * 4 + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeMinimalPdf({ withText }) {
  const contentStream = withText
    ? 'BT /F1 12 Tf 72 720 Td (Original clause text) Tj ET'
    : 'q 0.9 0.9 0.9 rg 50 50 100 100 re f Q';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R ${withText ? '/Resources << /Font << /F1 5 0 R >> >>' : ''} >>\nendobj\n`,
    `4 0 obj\n<< /Length ${Buffer.byteLength(contentStream, 'utf8')} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
    ...(withText
      ? [
          '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
        ]
      : []),
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += obj;
  }
  const xrefOffset = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'utf8');
}

after(async () => {
  _setTestAiEditResponderForTests(null);
  await new Promise(resolve => server.close(resolve));
  await persistenceModule.closePersistence();
  await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
});

test('DOCX paragraph anchor, @AI revision edit, follow-up reply, resolve/hide/reopen, and revision restore', async () => {
  const docxBuf = buildDocxFixture([
    { heading: true, text: 'Executive Summary' },
    { text: 'Revenue grew steadily during the first quarter.' },
    { text: 'Operating margin remained unchanged at twelve percent.' },
  ]);
  const docId = await seedDocument({
    filename: 'quarterly-report.docx',
    fileType: 'docx',
    mimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: docxBuf,
  });

  const openRes = await apiCall(ownerToken, 'GET', `/files/${docId}/preview`);
  assert.equal(openRes.status, 200);
  const preview = openRes.json.data;
  assert.equal(preview.format, 'docx');
  assert.equal(preview.revision.revisionNumber, 1);
  assert.equal(preview.access.mode, 'edit');
  const rev1Id = preview.revision.id;
  const targetBlock = preview.docx.blocks.find(b =>
    b.text.includes('Revenue grew steadily')
  );
  assert.ok(targetBlock);

  _setTestAiEditResponderForTests(async ctx => {
    if (ctx.instruction.includes('18%')) {
      assert.ok(ctx.selectedContent.includes('Revenue grew steadily'));
      return {
        summary: 'Add 18% figure',
        explanation: 'Updated paragraph to include exact 18% YoY figure.',
        replacementText: 'Revenue grew by 18% YoY during the first quarter.',
      };
    }
    assert.ok(ctx.selectedContent.includes('18% YoY'));
    assert.ok(ctx.history.length >= 2);
    return {
      summary: 'Tighten wording for executive tone',
      explanation: 'Refined follow-up executive phrasing.',
      replacementText: 'Revenue increased 18% YoY in Q1 (audited).',
    };
  });

  // Create thread + @AI edit
  const createRes = await apiCall(
    ownerToken,
    'POST',
    `/files/${docId}/threads`,
    {
      revisionId: rev1Id,
      anchor: {
        kind: 'docx_text',
        blockId: targetBlock.id,
        quote: 'Revenue grew steadily during the first quarter.',
      },
      body: '@AI Include the 18% YoY growth figure',
      editIntent: 'edit_content',
      triggerAi: true,
    }
  );
  assert.equal(createRes.status, 201);
  const { thread, createdRevision } = createRes.json.data;
  assert.equal(thread.status, 'pending_review');
  assert.equal(createdRevision.revisionNumber, 2);
  assert.ok(thread.messages.some(m => m.authorKind === 'ai' && m.diff));

  // Verify revision 2 binary is a valid DOCX containing new text
  const rawRev2 = await fetch(
    `http://127.0.0.1:${port}/api/document-review/files/${docId}/revisions/${createdRevision.id}/raw`,
    { headers: { Authorization: `Bearer ${ownerToken}` } }
  );
  assert.equal(rawRev2.status, 200);
  const parsedRev2 = parseDocxPreview(Buffer.from(await rawRev2.arrayBuffer()));
  assert.ok(
    parsedRev2.blocks.some(b =>
      b.text.includes('Revenue grew by 18% YoY during the first quarter.')
    )
  );

  // Follow-up reply edit in same thread -> Revision #3
  const replyRes = await apiCall(
    ownerToken,
    'POST',
    `/threads/${thread.id}/replies`,
    {
      body: '@AI Make it tighter and mark Q1 audited',
      editIntent: 'edit_content',
      triggerAi: true,
    }
  );
  assert.equal(replyRes.status, 200);
  assert.equal(replyRes.json.data.createdRevision.revisionNumber, 3);
  assert.equal(replyRes.json.data.thread.id, thread.id);

  // Resolve -> hidden by default -> visible when includeResolved=true -> Reopen
  const resolveRes = await apiCall(
    ownerToken,
    'POST',
    `/threads/${thread.id}/resolve`
  );
  assert.equal(resolveRes.status, 200);
  assert.equal(resolveRes.json.data.status, 'resolved');

  const defaultThreads = await apiCall(
    ownerToken,
    'GET',
    `/files/${docId}/threads`
  );
  assert.equal(defaultThreads.json.data.length, 0);

  const allThreads = await apiCall(
    ownerToken,
    'GET',
    `/files/${docId}/threads?includeResolved=true`
  );
  assert.equal(allThreads.json.data.length, 1);

  const reopenRes = await apiCall(
    ownerToken,
    'POST',
    `/threads/${thread.id}/reopen`
  );
  assert.equal(reopenRes.status, 200);
  assert.equal(reopenRes.json.data.status, 'open');

  // Restore Revision #1 -> Revision #4 preserves history and restores original text
  const restoreRes = await apiCall(
    ownerToken,
    'POST',
    `/files/${docId}/revisions/${rev1Id}/restore`
  );
  assert.equal(restoreRes.status, 200);
  assert.equal(restoreRes.json.data.revision.revisionNumber, 4);
  assert.equal(restoreRes.json.data.revision.createdByKind, 'restore');
  assert.ok(
    restoreRes.json.data.docx.blocks.some(b =>
      b.text.includes('Revenue grew steadily during the first quarter.')
    )
  );
});

test('XLSX range anchor, formula bar inspection, @AI cell/formula update, and cell diff', async () => {
  const xlsxBuf = buildXlsxFixture();
  const docId = await seedDocument({
    filename: 'annual-budget.xlsx',
    fileType: 'xlsx',
    mimeType:
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: xlsxBuf,
  });

  const openRes = await apiCall(ownerToken, 'GET', `/files/${docId}/preview`);
  assert.equal(openRes.status, 200);
  const preview = openRes.json.data;
  assert.equal(preview.format, 'xlsx');
  assert.equal(preview.xlsx.sheets.length, 2);
  assert.equal(preview.xlsx.sheets[0].name, 'Budget');
  assert.equal(preview.xlsx.sheets[0].cells.B4.formula, '=SUM(B2:B3)');

  _setTestAiEditResponderForTests(async () => ({
    summary: 'Increase Compute to 150 and recalculate Total',
    explanation: 'Updated B2 and kept dynamic formula =SUM(B2:B3) in B4.',
    cellUpdates: {
      B2: { value: 150 },
      B4: { formula: '=SUM(B2:B3)', value: 350 },
    },
  }));

  const createRes = await apiCall(
    ownerToken,
    'POST',
    `/files/${docId}/threads`,
    {
      revisionId: preview.revision.id,
      anchor: {
        kind: 'xlsx_range',
        sheetName: 'Budget',
        range: 'B2:B4',
      },
      body: '@AI Increase Compute budget B2 to 150 and update Total',
      editIntent: 'edit_content',
      triggerAi: true,
    }
  );
  assert.equal(createRes.status, 201);
  const { thread, createdRevision } = createRes.json.data;
  assert.equal(createdRevision.revisionNumber, 2);

  const aiMsg = thread.messages.find(m => m.authorKind === 'ai');
  assert.ok(
    aiMsg.diff.cellChanges.some(c => c.ref === 'B2' && c.afterValue === '150')
  );
  assert.ok(
    aiMsg.diff.cellChanges.some(
      c => c.ref === 'B4' && c.afterFormula === '=SUM(B2:B3)'
    )
  );

  const rawRev2 = await fetch(
    `http://127.0.0.1:${port}/api/document-review/files/${docId}/revisions/${createdRevision.id}/raw`,
    { headers: { Authorization: `Bearer ${ownerToken}` } }
  );
  const parsedXlsx2 = parseXlsxPreview(
    Buffer.from(await rawRev2.arrayBuffer())
  );
  assert.equal(parsedXlsx2.sheets[0].cells.B2.value, '150');
  assert.equal(parsedXlsx2.sheets[0].cells.B4.formula, '=SUM(B2:B3)');
});

test('manual Word edits preserve tables and styles, append and clear text, and reject stale writes', async () => {
  const { readZipArchive } = await distModule('utils/zipArchive.js');
  const buffer = writeZipArchive([
    {
      path: 'word/document.xml',
      data: Buffer.from(
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Introduction</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Table cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold: </w:t></w:r><w:r><w:t>Old text</w:t></w:r></w:p><w:sectPr/></w:body></w:document>'
      ),
    },
  ]);
  const id = await seedDocument({
    filename: 'manual.docx',
    fileType: 'docx',
    buffer,
    mimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  const path = `/files/${id}`;
  const initial = (await apiCall(ownerToken, 'GET', `${path}/preview`)).json
    .data;
  const officeEdit = {
    baseRevisionId: initial.revision.id,
    kind: 'docx_paragraph',
    blockId: 'p-1',
    value: 'Bold: New & improved',
  };
  assert.equal(
    (await apiCall(strangerToken, 'POST', `${path}/revisions`, { officeEdit }))
      .status,
    404
  );
  let saved = await apiCall(ownerToken, 'POST', `${path}/revisions`, {
    officeEdit,
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  assert.equal(saved.json.data.revision.createdByKind, 'user');
  const content = saved.json.data.preview.docx.blocks;
  assert.equal(
    content.find(block => block.id === 'p-1').text,
    officeEdit.value
  );
  assert.deepEqual(content.find(block => block.kind === 'table').rows, [
    ['Table cell'],
  ]);
  const raw = await fetch(
    `http://127.0.0.1:${port}/api/document-review${path}/revisions/${saved.json.data.revision.id}/raw`,
    { headers: { Authorization: `Bearer ${ownerToken}` } }
  );
  const xml = readZipArchive(Buffer.from(await raw.arrayBuffer()))
    .read('word/document.xml')
    .toString('utf8');
  assert.match(xml, /<w:rPr><w:b\/><\/w:rPr><w:t>Bold: <\/w:t>/);
  const stale = await apiCall(ownerToken, 'POST', `${path}/revisions`, {
    officeEdit,
  });
  assert.equal(stale.status, 409);
  saved = await apiCall(ownerToken, 'POST', `${path}/revisions`, {
    officeEdit: {
      baseRevisionId: saved.json.data.revision.id,
      kind: 'docx_append',
      value: 'New final paragraph',
    },
  });
  assert.equal(saved.status, 201);
  assert.equal(
    saved.json.data.preview.docx.blocks.at(-1).text,
    'New final paragraph'
  );
  saved = await apiCall(ownerToken, 'POST', `${path}/revisions`, {
    officeEdit: {
      ...officeEdit,
      baseRevisionId: saved.json.data.revision.id,
      value: '',
    },
  });
  assert.equal(saved.status, 201);
  assert.equal(
    saved.json.data.preview.docx.blocks.find(block => block.id === 'p-1').text,
    ''
  );
  saved = await apiCall(ownerToken, 'POST', `${path}/revisions`, {
    officeEdit: {
      ...officeEdit,
      baseRevisionId: saved.json.data.revision.id,
      value: 'First line\nSecond paragraph',
    },
  });
  assert.equal(saved.status, 201);
  assert.deepEqual(
    saved.json.data.preview.docx.blocks.slice(-3).map(block => block.text),
    ['First line', 'Second paragraph', 'New final paragraph']
  );
});

test('revision blobs survive cleanup and missing revisions use only identical source bytes', async () => {
  const original = buildDocxFixture([{ text: 'Original paragraph' }]);
  const id = await seedDocument({
    filename: 'recover.docx',
    fileType: 'docx',
    mimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: original,
  });
  const path = `/files/${id}`;
  const initial = await apiCall(ownerToken, 'GET', `${path}/preview`);
  assert.equal(initial.status, 200);
  const revisionId = initial.json.data.revision.id;
  const { blob_id: blobId } = getDatabase()
    .prepare('SELECT blob_id FROM document_revisions WHERE id = ?')
    .get(revisionId);
  const platform = getPlatformStorageRuntime();
  await platform.blobStore.reconcileOrphans({
    olderThan: new Date(Date.now() + 60_000),
    maxEntries: 10_000,
    isReferenced: id => platform.blobReferences.isReferenced(id),
  });
  assert.equal(
    (await platform.blobStore.stat(blobId, OWNER)).size,
    original.length
  );
  await platform.blobStore.delete({ id: blobId, ownerUserId: OWNER });
  const recovered = await apiCall(ownerToken, 'GET', `${path}/preview`);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.json.data.revision.id, revisionId);
  assert.equal(recovered.json.data.docx.blocks[0].text, 'Original paragraph');
  const raw = await apiCall(
    ownerToken,
    'GET',
    `${path}/revisions/${revisionId}/raw`,
    undefined,
    {
      Range: 'bytes=0-1',
    }
  );
  assert.equal(raw.status, 206);
  assert.equal(raw.json, 'PK');
  const saved = await apiCall(ownerToken, 'POST', `${path}/revisions`, {
    officeEdit: {
      kind: 'docx_autosave',
      baseRevisionId: revisionId,
      value: '',
      paragraphs: { 'p-0': 'Changed paragraph' },
    },
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  const missing = await apiCall(
    ownerToken,
    'GET',
    `${path}/preview?revisionId=${revisionId}`
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.json.code, 'REVISION_BLOB_MISSING');
});

test('manual Excel edits add, change and clear cells without changing another sheet', async () => {
  const id = await seedDocument({
    filename: 'manual.xlsx',
    fileType: 'xlsx',
    buffer: buildXlsxFixture(),
    mimeType:
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const path = `/files/${id}`;
  let revision = (await apiCall(ownerToken, 'GET', `${path}/preview`)).json.data
    .revision;
  for (const [cell, value] of [
    ['C2', '001'],
    ['B2', '125'],
    ['A3', ''],
  ]) {
    const res = await apiCall(ownerToken, 'POST', `${path}/revisions`, {
      officeEdit: {
        baseRevisionId: revision.id,
        kind: 'xlsx_cell',
        sheetName: 'Budget',
        cell,
        value,
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    revision = res.json.data.revision;
    const [budget, summary] = res.json.data.preview.xlsx.sheets;
    assert.equal(budget.cells[cell].value, value);
    assert.equal(budget.cells.B4.formula, '=SUM(B2:B3)');
    assert.equal(summary.cells.A1.value, 'Summary OK');
  }
  const invalid = await apiCall(ownerToken, 'POST', `${path}/revisions`, {
    officeEdit: {
      baseRevisionId: revision.id,
      kind: 'xlsx_cell',
      sheetName: 'No such sheet',
      cell: 'A1',
      value: 'wrong',
    },
  });
  assert.equal(invalid.status, 422);
});

test('Excel autosave commits edits across sheets atomically and preserves literal values', async () => {
  const id = await seedDocument({
    filename: 'autosave.xlsx',
    fileType: 'xlsx',
    buffer: buildXlsxFixture(),
    mimeType:
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const path = `/files/${id}`;
  const preview = (await apiCall(ownerToken, 'GET', `${path}/preview`)).json
    .data;
  const save = cells =>
    apiCall(ownerToken, 'POST', `${path}/revisions`, {
      officeEdit: {
        kind: 'xlsx_autosave',
        baseRevisionId: preview.revision.id,
        value: '',
        cells,
      },
    });
  const cells = [
    { sheetName: 'Budget', cell: 'C2', value: '001' },
    { sheetName: 'Budget', cell: 'A3', value: '' },
    { sheetName: 'Summary', cell: 'A1', value: 'Updated summary' },
  ];
  const invalid = await save([
    ...cells,
    { sheetName: 'Missing', cell: 'A1', value: 'Invalid' },
  ]);
  assert.equal(invalid.status, 422);
  const saved = await save(cells);
  assert.equal(saved.status, 201, JSON.stringify(saved.json));
  const result = saved.json.data.preview;
  assert.equal(
    result.revision.revisionNumber,
    preview.revision.revisionNumber + 1
  );
  const [budget, summary] = result.xlsx.sheets;
  assert.equal(budget.cells.C2.value, '001');
  assert.equal(budget.cells.A3.value, '');
  assert.equal(budget.cells.B4.formula, '=SUM(B2:B3)');
  assert.equal(summary.cells.A1.value, 'Updated summary');
});

test('Word autosave commits multiple paragraphs together and preserves line breaks on a second edit', async () => {
  const id = await seedDocument({
    filename: 'autosave.docx',
    fileType: 'docx',
    mimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: buildDocxFixture([
      { text: 'First paragraph' },
      { text: 'Second paragraph' },
    ]),
  });
  const path = `/files/${id}`;
  let revision = (await apiCall(ownerToken, 'GET', `${path}/preview`)).json.data
    .revision;
  for (const tail of ['New line', 'Updated line']) {
    const saved = await apiCall(ownerToken, 'POST', `${path}/revisions`, {
      officeEdit: {
        kind: 'docx_autosave',
        baseRevisionId: revision.id,
        value: '',
        paragraphs: {
          'p-0': `First paragraph\n${tail}`,
          'p-1': 'Updated second paragraph',
        },
      },
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.json));
    assert.equal(
      saved.json.data.revision.revisionNumber,
      revision.revisionNumber + 1
    );
    assert.deepEqual(
      saved.json.data.preview.docx.blocks.map(({ id, text }) => [id, text]),
      [
        ['p-0', `First paragraph\n${tail}`],
        ['p-1', 'Updated second paragraph'],
      ]
    );
    revision = saved.json.data.revision;
  }
});

test('Excel inserts and deletes cells, rows and columns without shifting another worksheet', async () => {
  const { readZipArchive } = await distModule('utils/zipArchive.js');
  const path = 'xl/worksheets/sheet1.xml';
  const entries = readZipArchive(buildXlsxFixture()).readAllEntries();
  const original = entries.get(path).toString('utf8');
  entries.set(path, Buffer.from(original.replace(/<f>[^<]*<\/f>/g, '')));
  const seed = buffer =>
    seedDocument({
      filename: 'structure.xlsx',
      fileType: 'xlsx',
      buffer,
      mimeType:
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
  const id = await seed(writeZipArchive(entries));
  let rev = (await apiCall(ownerToken, 'GET', `/files/${id}/preview`)).json.data
    .revision;
  const change = async (axis, action, cell) => {
    const res = await apiCall(ownerToken, 'POST', `/files/${id}/revisions`, {
      officeEdit: {
        kind: 'xlsx_structure',
        baseRevisionId: rev.id,
        value: '',
        sheetName: 'Budget',
        axis,
        action,
        cell,
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    rev = res.json.data.revision;
    assert.equal(
      res.json.data.preview.xlsx.sheets[1].cells.A1.value,
      'Summary OK'
    );
    return res.json.data.preview.xlsx.sheets[0].cells;
  };
  assert.equal((await change('row', 'insert', 'A2')).B3.value, '100');
  assert.equal((await change('column', 'insert', 'B1')).C3.value, '100');
  assert.equal((await change('cell', 'insert', 'C3')).D3.value, '100');
  assert.equal((await change('cell', 'delete', 'C3')).C3.value, '100');
  assert.equal((await change('column', 'delete', 'B1')).B3.value, '100');
  assert.equal((await change('row', 'delete', 'A2')).B2.value, '100');
  const formulaId = await seed(buildXlsxFixture());
  const formulaRevision = (
    await apiCall(ownerToken, 'GET', `/files/${formulaId}/preview`)
  ).json.data.revision;
  const unsafe = await apiCall(
    ownerToken,
    'POST',
    `/files/${formulaId}/revisions`,
    {
      officeEdit: {
        kind: 'xlsx_structure',
        baseRevisionId: formulaRevision.id,
        value: '',
        sheetName: 'Budget',
        axis: 'row',
        action: 'delete',
        cell: 'A2',
      },
    }
  );
  assert.equal(unsafe.status, 422);
});

test('Image region W3C rectangle annotation vs polygon pixel edit revision', async () => {
  const pngBuf = makeSolidPng(48, 48);
  const originalSha = crypto.createHash('sha256').update(pngBuf).digest('hex');
  const docId = await seedDocument({
    filename: 'mockup.png',
    fileType: 'txt',
    mimeType: 'image/png',
    buffer: pngBuf,
  });

  const openRes = await apiCall(ownerToken, 'GET', `/files/${docId}/preview`);
  assert.equal(openRes.status, 200);
  assert.equal(openRes.json.data.format, 'image');
  assert.equal(openRes.json.data.image.width, 48);
  assert.equal(openRes.json.data.image.height, 48);

  _setTestAiEditResponderForTests(async ctx => ({
    summary:
      ctx.editIntent === 'annotate' ? 'Region note' : 'Highlight pixel region',
    explanation: `Processed ${ctx.editIntent} on ${ctx.anchor.kind}`,
  }));

  // 1) Annotate intent with W3C FragmentSelector preserves exact original PNG bytes
  const annRes = await apiCall(ownerToken, 'POST', `/files/${docId}/threads`, {
    revisionId: openRes.json.data.revision.id,
    anchor: {
      kind: 'image_rect',
      rect: { x: 0.1, y: 0.1, w: 0.4, h: 0.4 },
      w3cSelector: {
        type: 'FragmentSelector',
        conformsTo: 'http://www.w3.org/TR/media-frags/',
        value: 'xywh=percent:10,10,40,40',
      },
    },
    body: '@AI Annotate header padding bug',
    editIntent: 'annotate',
    triggerAi: true,
  });
  assert.equal(annRes.status, 201);
  assert.equal(annRes.json.data.createdRevision.sha256, originalSha);
  assert.equal(
    annRes.json.data.thread.messages.find(m => m.authorKind === 'ai').diff.kind,
    'annotation'
  );

  // 2) Edit content intent with W3C SvgSelector polygon produces composited PNG revision
  const editRes = await apiCall(ownerToken, 'POST', `/files/${docId}/threads`, {
    revisionId: annRes.json.data.createdRevision.id,
    anchor: {
      kind: 'image_polygon',
      polygon: [
        [0.2, 0.2],
        [0.8, 0.2],
        [0.5, 0.8],
      ],
      w3cSelector: {
        type: 'SvgSelector',
        value:
          '<svg viewBox="0 0 1000 1000"><polygon points="200,200 800,200 500,800" /></svg>',
      },
    },
    body: '@AI Highlight callout triangle region',
    editIntent: 'edit_content',
    triggerAi: true,
  });
  assert.equal(editRes.status, 201);
  const editedRev = editRes.json.data.createdRevision;
  assert.notEqual(editedRev.sha256, originalSha);
  const aiMsg = editRes.json.data.thread.messages.find(
    m => m.authorKind === 'ai'
  );
  assert.equal(aiMsg.diff.kind, 'image');
  assert.ok(aiMsg.diff.beforeRevisionId);
  assert.equal(aiMsg.diff.afterRevisionId, editedRev.id);

  // Verify composited PNG signature
  const rawImg = await fetch(
    `http://127.0.0.1:${port}/api/document-review/files/${docId}/revisions/${editedRev.id}/raw`,
    { headers: { Authorization: `Bearer ${ownerToken}` } }
  );
  const imgOutBuf = Buffer.from(await rawImg.arrayBuffer());
  assert.deepEqual(
    imgOutBuf.subarray(0, 8),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  );
});

test('Access control (read-only 403, unshared 404), document locks (423), and remote provider data policy', async () => {
  const docId = await seedDocument({
    filename: 'acl-test.md',
    fileType: 'md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# ACL Test\n\nOriginal protected line.\n', 'utf8'),
  });

  await grantService.createGrant(ownerActor, {
    resourceType: 'document',
    resourceId: docId,
    principalType: 'user',
    principalId: READER,
    permission: 'read',
  });
  await grantService.createGrant(ownerActor, {
    resourceType: 'document',
    resourceId: docId,
    principalType: 'user',
    principalId: WRITER,
    permission: 'write',
  });

  // Stranger gets 404
  const strangerRes = await apiCall(
    strangerToken,
    'GET',
    `/files/${docId}/preview`
  );
  assert.equal(strangerRes.status, 404);

  // Reader opens in view mode; write ops reject with 403
  const readerPreview = await apiCall(
    readerToken,
    'GET',
    `/files/${docId}/preview`
  );
  assert.equal(readerPreview.status, 200);
  assert.equal(readerPreview.json.data.access.mode, 'view');
  assert.equal(readerPreview.json.data.access.canWrite, false);

  const readerEdit = await apiCall(
    readerToken,
    'POST',
    `/files/${docId}/threads`,
    {
      revisionId: readerPreview.json.data.revision.id,
      anchor: {
        kind: 'markdown_range',
        startLine: 3,
        endLine: 3,
        quote: 'Original protected line.',
      },
      body: '@AI change it',
      editIntent: 'edit_content',
      triggerAi: true,
    }
  );
  assert.equal(readerEdit.status, 403);

  // Owner creates a human thread; Reader cannot resolve it (403)
  const ownerThreadRes = await apiCall(
    ownerToken,
    'POST',
    `/files/${docId}/threads`,
    {
      revisionId: readerPreview.json.data.revision.id,
      anchor: {
        kind: 'markdown_range',
        startLine: 3,
        endLine: 3,
        quote: 'Original protected line.',
      },
      body: 'Please verify spelling.',
      editIntent: 'annotate',
      triggerAi: false,
    }
  );
  assert.equal(ownerThreadRes.status, 201);
  const threadId = ownerThreadRes.json.data.thread.id;

  const readerResolve = await apiCall(
    readerToken,
    'POST',
    `/threads/${threadId}/resolve`
  );
  assert.equal(readerResolve.status, 403);

  const readerRestore = await apiCall(
    readerToken,
    'POST',
    `/files/${docId}/revisions/${readerPreview.json.data.revision.id}/restore`
  );
  assert.equal(readerRestore.status, 403);

  // Lock blocks Writer with 423 until Owner unlocks
  const lockRes = await apiCall(ownerToken, 'PUT', `/files/${docId}/lock`, {
    reason: 'Owner finalizing',
  });
  assert.equal(lockRes.status, 200);

  const writerBlocked = await apiCall(
    writerToken,
    'POST',
    `/files/${docId}/threads`,
    {
      revisionId: readerPreview.json.data.revision.id,
      anchor: {
        kind: 'markdown_range',
        startLine: 3,
        endLine: 3,
        quote: 'Original protected line.',
      },
      body: '@AI edit while locked',
      editIntent: 'edit_content',
      triggerAi: true,
    }
  );
  assert.equal(writerBlocked.status, 423);

  await apiCall(ownerToken, 'DELETE', `/files/${docId}/lock`);

  // Remote provider blocked by policy when DOCUMENT_AI_ALLOW_REMOTE_PROVIDERS=false
  const prevPolicy = process.env.DOCUMENT_AI_ALLOW_REMOTE_PROVIDERS;
  process.env.DOCUMENT_AI_ALLOW_REMOTE_PROVIDERS = 'false';
  let invokedAi = false;
  _setTestAiEditResponderForTests(async () => {
    invokedAi = true;
    return { explanation: 'should never run', replacementText: 'blocked' };
  });
  try {
    const policyRes = await apiCall(
      writerToken,
      'POST',
      `/files/${docId}/threads`,
      {
        revisionId: readerPreview.json.data.revision.id,
        anchor: {
          kind: 'markdown_range',
          startLine: 3,
          endLine: 3,
          quote: 'Original protected line.',
        },
        body: '@AI send to remote cloud plugin',
        editIntent: 'edit_content',
        triggerAi: true,
        model: 'gpt-4o',
        providerSelection: { providerType: 'plugin', providerId: 'openai' },
        allowRemoteProviderConsent: true,
      }
    );
    assert.equal(policyRes.status, 403);
    assert.equal(policyRes.json.code, 'DOCUMENT_REMOTE_PROVIDER_BLOCKED');
    assert.equal(invokedAi, false);
  } finally {
    if (prevPolicy === undefined)
      delete process.env.DOCUMENT_AI_ALLOW_REMOTE_PROVIDERS;
    else process.env.DOCUMENT_AI_ALLOW_REMOTE_PROVIDERS = prevPolicy;
  }
});

test('Two-user concurrent edit: deterministic non-overlapping re-anchor and overlapping 409 conflict preservation', async () => {
  const docxBuf = buildDocxFixture([
    { text: 'Paragraph One stays clear.' },
    { text: 'Paragraph Two covers compliance.' },
  ]);
  const docId = await seedDocument({
    filename: 'concurrent.docx',
    fileType: 'docx',
    mimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: docxBuf,
  });
  await grantService.createGrant(ownerActor, {
    resourceType: 'document',
    resourceId: docId,
    principalType: 'user',
    principalId: WRITER,
    permission: 'write',
  });

  const openRes = await apiCall(ownerToken, 'GET', `/files/${docId}/preview`);
  const rev1Id = openRes.json.data.revision.id;
  const p1 = openRes.json.data.docx.blocks[0];
  const p2 = openRes.json.data.docx.blocks[1];

  // Case A: Non-overlapping concurrent edit -> User A pauses on P1 while User B edits P2 -> both edits preserved!
  let releaseP1Ai;
  let notifyP1Started;
  const p1StartedPromise = new Promise(r => {
    notifyP1Started = r;
  });
  const p1BarrierPromise = new Promise(r => {
    releaseP1Ai = r;
  });

  _setTestAiEditResponderForTests(async ctx => {
    if (ctx.anchor.blockId === p1.id) {
      notifyP1Started();
      await p1BarrierPromise;
      return {
        summary: 'Edit P1',
        explanation: 'Edited P1 safely after re-anchor.',
        replacementText: 'Paragraph One updated cleanly.',
      };
    }
    return {
      summary: 'Edit P2',
      explanation: 'Edited P2 first.',
      replacementText: 'Paragraph Two updated for SOC2 compliance.',
    };
  });

  const ownerP1Promise = apiCall(
    ownerToken,
    'POST',
    `/files/${docId}/threads`,
    {
      revisionId: rev1Id,
      anchor: { kind: 'docx_text', blockId: p1.id, quote: p1.text },
      body: '@AI update paragraph one',
      editIntent: 'edit_content',
      triggerAi: true,
    }
  );
  await p1StartedPromise;

  const writerP2Res = await apiCall(
    writerToken,
    'POST',
    `/files/${docId}/threads`,
    {
      revisionId: rev1Id,
      anchor: { kind: 'docx_text', blockId: p2.id, quote: p2.text },
      body: '@AI update paragraph two',
      editIntent: 'edit_content',
      triggerAi: true,
    }
  );
  assert.equal(writerP2Res.status, 201);
  assert.equal(writerP2Res.json.data.createdRevision.revisionNumber, 2);

  releaseP1Ai();
  const ownerP1Res = await ownerP1Promise;
  assert.equal(ownerP1Res.status, 201);
  assert.equal(ownerP1Res.json.data.createdRevision.revisionNumber, 3);

  const afterCaseA = await apiCall(
    ownerToken,
    'GET',
    `/files/${docId}/preview`
  );
  assert.ok(
    afterCaseA.json.data.docx.blocks.some(b =>
      b.text.includes('Paragraph One updated cleanly.')
    )
  );
  assert.ok(
    afterCaseA.json.data.docx.blocks.some(b =>
      b.text.includes('Paragraph Two updated for SOC2 compliance.')
    )
  );

  // Case B: Overlapping concurrent edit on P1 -> preserves Writer's rev #4 untouched and marks Owner's thread as conflict (409)
  const rev3Id = afterCaseA.json.data.revision.id;
  let releaseOverlap;
  let notifyOverlapStarted;
  const overlapStarted = new Promise(r => {
    notifyOverlapStarted = r;
  });
  const overlapBarrier = new Promise(r => {
    releaseOverlap = r;
  });

  _setTestAiEditResponderForTests(async ctx => {
    if (ctx.instruction.includes('Owner competing')) {
      notifyOverlapStarted();
      await overlapBarrier;
      return {
        summary: 'Competing P1 edit',
        explanation: 'Should conflict instead of overwriting.',
        replacementText: 'Paragraph One overwritten by stale edit',
      };
    }
    return {
      summary: 'Writer won race on P1',
      explanation: 'Updated P1 first.',
      replacementText: 'Paragraph One rewritten by Writer first.',
    };
  });

  const ownerOverlapPromise = apiCall(
    ownerToken,
    'POST',
    `/files/${docId}/threads`,
    {
      revisionId: rev3Id,
      anchor: {
        kind: 'docx_text',
        blockId: p1.id,
        quote: 'Paragraph One updated cleanly.',
      },
      body: '@AI Owner competing edit',
      editIntent: 'edit_content',
      triggerAi: true,
    }
  );
  await overlapStarted;

  const writerOverlapRes = await apiCall(
    writerToken,
    'POST',
    `/files/${docId}/threads`,
    {
      revisionId: rev3Id,
      anchor: {
        kind: 'docx_text',
        blockId: p1.id,
        quote: 'Paragraph One updated cleanly.',
      },
      body: '@AI Writer edit P1 immediately',
      editIntent: 'edit_content',
      triggerAi: true,
    }
  );
  assert.equal(writerOverlapRes.status, 201);
  const latestRev4Id = writerOverlapRes.json.data.createdRevision.id;

  releaseOverlap();
  const conflictRes = await ownerOverlapPromise;
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.json.code, 'DOCUMENT_CONFLICT');
  assert.equal(conflictRes.json.data.conflict, true);
  assert.equal(conflictRes.json.data.latestRevisionId, latestRev4Id);
  assert.equal(conflictRes.json.data.thread.anchorStatus, 'conflict');

  // Verify latest revision remained Writer's #4 untouched
  const latestPreview = await apiCall(
    ownerToken,
    'GET',
    `/files/${docId}/preview`
  );
  assert.equal(latestPreview.json.data.revision.id, latestRev4Id);
  assert.ok(
    latestPreview.json.data.docx.blocks.some(b =>
      b.text.includes('Paragraph One rewritten by Writer first.')
    )
  );

  // Recover conflicted thread via reanchor onto rev4
  const reanchorRes = await apiCall(
    ownerToken,
    'PATCH',
    `/threads/${conflictRes.json.data.thread.id}/reanchor`,
    {
      revisionId: latestRev4Id,
      anchor: {
        kind: 'docx_text',
        blockId: p1.id,
        quote: 'Paragraph One rewritten by Writer first.',
      },
    }
  );
  assert.equal(reanchorRes.status, 200);
  assert.equal(reanchorRes.json.data.anchorStatus, 'attached');
  assert.equal(reanchorRes.json.data.currentRevisionId, latestRev4Id);
});

test('PDF edit offers Word without creating a revision, scanned PDF annotations preserve bytes, and HTML stays sandboxed', async () => {
  const textPdfId = await seedDocument({
    filename: 'contract-text.pdf',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    buffer: makeMinimalPdf({ withText: true }),
  });
  const textPdfOpen = await apiCall(
    ownerToken,
    'GET',
    `/files/${textPdfId}/preview`
  );
  assert.equal(textPdfOpen.status, 200);
  assert.equal(textPdfOpen.json.data.pdf.hasTextLayer, true);

  _setTestAiEditResponderForTests(async () => ({
    summary: 'Expand clause text',
    explanation: 'Replaced short clause with lengthy indemnification wording.',
    replacementText:
      'This extraordinarily expanded replacement indemnification clause exceeds the original span character budget by a wide margin.',
  }));
  const pdfEditRes = await apiCall(
    ownerToken,
    'POST',
    `/files/${textPdfId}/threads`,
    {
      revisionId: textPdfOpen.json.data.revision.id,
      anchor: { kind: 'pdf_text', page: 1, quote: 'Original clause text' },
      body: '@AI Expand this clause',
      editIntent: 'edit_content',
      triggerAi: true,
    }
  );
  assert.equal(pdfEditRes.status, 201);
  const pdfOffer = pdfEditRes.json.data.thread.messages.find(
    m => m.authorKind === 'ai'
  );
  assert.equal(pdfOffer.promptKind, 'pdf_word_offer');
  assert.match(pdfOffer.body, /Word document.*\?/);
  assert.equal(pdfOffer.diff, null);
  assert.equal(pdfEditRes.json.data.createdRevision, null);
  assert.equal(pdfEditRes.json.data.thread.status, 'open');
  const revisions = await apiCall(
    ownerToken,
    'GET',
    `/files/${textPdfId}/revisions`
  );
  assert.deepEqual(
    revisions.json.data.map(revision => revision.id),
    [textPdfOpen.json.data.revision.id]
  );

  // 2) Explicit annotation on a scanned PDF keeps the source bytes intact
  const scannedBuf = makeMinimalPdf({ withText: false });
  const scannedSha = crypto
    .createHash('sha256')
    .update(scannedBuf)
    .digest('hex');
  const scannedPdfId = await seedDocument({
    filename: 'scanned-invoice.pdf',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    buffer: scannedBuf,
  });
  const scannedOpen = await apiCall(
    ownerToken,
    'GET',
    `/files/${scannedPdfId}/preview`
  );
  assert.equal(scannedOpen.status, 200);
  assert.equal(scannedOpen.json.data.pdf.hasTextLayer, false);

  const scannedThread = await apiCall(
    ownerToken,
    'POST',
    `/files/${scannedPdfId}/threads`,
    {
      revisionId: scannedOpen.json.data.revision.id,
      anchor: {
        kind: 'pdf_region',
        page: 1,
        rect: { x: 0.2, y: 0.2, w: 0.3, h: 0.2 },
      },
      body: '@AI Annotate this scanned region',
      editIntent: 'annotate',
      triggerAi: true,
    }
  );
  assert.equal(scannedThread.status, 201);
  assert.equal(scannedThread.json.data.createdRevision.sha256, scannedSha);
  assert.equal(
    scannedThread.json.data.thread.messages.find(m => m.authorKind === 'ai')
      .diff.kind,
    'annotation'
  );

  // 3) HTML preview sets sandboxed flag true
  const htmlId = await seedDocument({
    filename: 'preview-page.html',
    fileType: 'txt',
    mimeType: 'text/html',
    buffer: Buffer.from('<h1>Hi</h1><script>alert(1)</script>', 'utf8'),
  });
  const htmlOpen = await apiCall(ownerToken, 'GET', `/files/${htmlId}/preview`);
  assert.equal(htmlOpen.status, 200);
  assert.equal(htmlOpen.json.data.format, 'html');
  assert.equal(htmlOpen.json.data.html.sandboxed, true);

  // 4) Corrupt DOCX surfaces conversionError clearly while preserving download capability
  const corruptId = await seedDocument({
    filename: 'broken.docx',
    fileType: 'docx',
    mimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: Buffer.from('not-a-valid-zip-docx', 'utf8'),
  });
  const corruptOpen = await apiCall(
    ownerToken,
    'GET',
    `/files/${corruptId}/preview`
  );
  assert.equal(corruptOpen.status, 200);
  assert.equal(corruptOpen.json.data.format, 'docx');
  assert.ok(corruptOpen.json.data.conversionError);

  // 5) Chat artifact promotion & Markdown range edit round-trip
  const artifactId = `artifact:${randomUUID()}`;
  const artInit = await apiCall(
    ownerToken,
    'POST',
    `/files/${artifactId}/revisions`,
    {
      sourceKind: 'artifact',
      filename: 'design-notes.md',
      mimeType: 'text/markdown',
      content: '# Notes\n\nDraft bullet line.\n',
      summary: 'Opened from Chat Artifact',
    }
  );
  assert.equal(artInit.status, 201);
  assert.equal(artInit.json.data.preview.format, 'markdown');

  _setTestAiEditResponderForTests(async () => ({
    summary: 'Refine artifact Markdown note',
    explanation: 'Clarified Markdown draft bullet.',
    replacementText: 'Finalized bullet line with SLO targets.',
  }));
  const artEdit = await apiCall(
    ownerToken,
    'POST',
    `/files/${artifactId}/threads`,
    {
      revisionId: artInit.json.data.revision.id,
      anchor: {
        kind: 'markdown_range',
        startLine: 3,
        endLine: 3,
        quote: 'Draft bullet line.',
      },
      body: '@AI Replace draft bullet with finalized SLO target',
      editIntent: 'edit_content',
      triggerAi: true,
    }
  );
  assert.equal(artEdit.status, 201);
  assert.equal(artEdit.json.data.createdRevision.revisionNumber, 2);
});

test('PF02 Drive autoAi reads comments without @AI prefix, replies in-thread when action=reply, and edits on follow-up', async () => {
  const docxId = await seedDocument({
    filename: 'drive-autoai.docx',
    fileType: 'docx',
    mimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: buildDocxFixture([
      { heading: true, text: 'Architecture Proposal' },
      { text: 'Target latency under 120ms for regional reads.' },
    ]),
  });

  const openRes = await apiCall(ownerToken, 'GET', `/files/${docxId}/preview`);
  assert.equal(openRes.status, 200);
  const rev1Id = openRes.json.data.revision.id;
  const targetBlock = openRes.json.data.docx.blocks.find(b =>
    b.text.includes('120ms')
  );
  assert.ok(targetBlock);

  _setTestAiEditResponderForTests(async () => ({
    action: 'reply',
    summary: 'Answered latency question',
    explanation:
      'No document change requested yet; 120ms is the current target.',
    replacementText: targetBlock.text,
  }));

  const commentRes = await apiCall(
    ownerToken,
    'POST',
    `/files/${docxId}/threads`,
    {
      revisionId: rev1Id,
      anchor: {
        kind: 'docx_text',
        blockId: targetBlock.id,
        startOffset: 0,
        endOffset: targetBlock.text.length,
        quote: targetBlock.text,
      },
      body: 'Why did we pick 120ms here?',
      editIntent: 'annotate',
      autoAi: true,
    }
  );
  assert.equal(commentRes.status, 201);
  assert.equal(commentRes.json.data.createdRevision, null);
  const aiReplyMsg = commentRes.json.data.thread.messages.find(
    m => m.authorKind === 'ai'
  );
  assert.ok(aiReplyMsg);
  assert.match(aiReplyMsg.body, /120ms/);

  const revsAfterReply = await apiCall(
    ownerToken,
    'GET',
    `/files/${docxId}/revisions`
  );
  assert.equal(revsAfterReply.status, 200);
  assert.equal(revsAfterReply.json.data.length, 1);

  _setTestAiEditResponderForTests(async () => ({
    action: 'edit',
    summary: 'Lowered latency SLO to 80ms',
    explanation: 'Updated the target latency to 80ms per review comment.',
    replacementText: 'Target latency under 80ms for regional reads.',
  }));

  const followUpRes = await apiCall(
    ownerToken,
    'POST',
    `/threads/${commentRes.json.data.thread.id}/replies`,
    {
      body: 'Okay, tighten that target to 80ms please.',
      editIntent: 'edit_content',
      autoAi: true,
    }
  );
  assert.equal(followUpRes.status, 200);
  assert.ok(followUpRes.json.data.createdRevision);
  assert.equal(followUpRes.json.data.createdRevision.revisionNumber, 2);
});

test('pluginStreamAdapter extracts Responses SSE usage on response.done and prompt_tokens fallback', async () => {
  const { streamOpenAIResponsesResponse } = await distModule(
    'utils/pluginStreamAdapter.js'
  );
  const sseBody = [
    'event: response.output_text.delta\n',
    'data: {"type":"response.output_text.delta","delta":"Hello"}\n\n',
    'event: response.done\n',
    'data: {"type":"response.done","response":{"status":"completed","output":[{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"output_text","text":"Hello"}]}],"usage":{"prompt_tokens":19,"completion_tokens":7,"total_tokens":26}}}\n\n',
  ].join('');

  const mockResponse = new Response(
    Readable.toWeb(Readable.from([Buffer.from(sseBody, 'utf8')])),
    {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }
  );

  const chunks = [];
  for await (const chunk of streamOpenAIResponsesResponse(mockResponse)) {
    chunks.push(chunk);
  }
  const usageChunk = chunks.find(c => c.type === 'usage');
  assert.ok(usageChunk, 'expected usage chunk from response.done');
  assert.equal(usageChunk.usage.promptTokens, 19);
  assert.equal(usageChunk.usage.completionTokens, 7);
  assert.equal(usageChunk.usage.totalTokens, 26);
});

test('PF02 remote provider consent preflight blocks DB writes until per-action consent is granted', async () => {
  const prevPolicy = process.env.DOCUMENT_AI_ALLOW_REMOTE_PROVIDERS;
  delete process.env.DOCUMENT_AI_ALLOW_REMOTE_PROVIDERS;

  const docId = await seedDocument({
    filename: 'remote-consent-gate.docx',
    fileType: 'docx',
    mimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: buildDocxFixture([
      { heading: true, text: 'Confidential Roadmap' },
      { text: 'Quarter one target stays confidential until board approval.' },
    ]),
  });

  try {
    const openRes = await apiCall(ownerToken, 'GET', `/files/${docId}/preview`);
    assert.equal(openRes.status, 200);
    const rev1Id = openRes.json.data.revision.id;
    const block = openRes.json.data.docx.blocks.find(b =>
      b.text.includes('board approval')
    );
    assert.ok(block);

    let aiCalls = 0;
    _setTestAiEditResponderForTests(async () => {
      aiCalls += 1;
      return {
        action: 'reply',
        summary: 'Reviewed confidential sentence',
        explanation: 'Acknowledged remote review request.',
        replacementText: block.text,
      };
    });

    // 1) Creating a thread with autoAi and no consent fails preflight with 403 and inserts 0 threads
    const deniedCreate = await apiCall(
      ownerToken,
      'POST',
      `/files/${docId}/threads`,
      {
        revisionId: rev1Id,
        anchor: {
          kind: 'docx_text',
          blockId: block.id,
          quote: block.text,
        },
        body: 'Review this clause for executive tone.',
        editIntent: 'edit_content',
        autoAi: true,
        model: 'gpt-4o',
        providerSelection: { providerType: 'plugin', providerId: 'openai' },
        allowRemoteProviderConsent: false,
      }
    );
    assert.equal(deniedCreate.status, 403);
    assert.equal(
      deniedCreate.json.code,
      'DOCUMENT_REMOTE_PROVIDER_CONSENT_REQUIRED'
    );
    assert.equal(deniedCreate.json.data.providerLabel, 'openai');
    assert.equal(aiCalls, 0);

    const threadsBeforeConsent = await apiCall(
      ownerToken,
      'GET',
      `/files/${docId}/threads`
    );
    assert.equal(threadsBeforeConsent.status, 200);
    assert.equal(threadsBeforeConsent.json.data.length, 0);

    // 2) Granting explicit consent for that create action succeeds once
    const allowedCreate = await apiCall(
      ownerToken,
      'POST',
      `/files/${docId}/threads`,
      {
        revisionId: rev1Id,
        anchor: {
          kind: 'docx_text',
          blockId: block.id,
          quote: block.text,
        },
        body: 'Review this clause for executive tone.',
        editIntent: 'edit_content',
        autoAi: true,
        model: 'gpt-4o',
        providerSelection: { providerType: 'plugin', providerId: 'openai' },
        allowRemoteProviderConsent: true,
      }
    );
    assert.equal(allowedCreate.status, 201);
    assert.equal(aiCalls, 1);
    const threadId = allowedCreate.json.data.thread.id;

    // 3) Follow-up reply without fresh per-action consent fails preflight with 403, adds 0 messages, and never flips thread to ai_processing
    const deniedReply = await apiCall(
      ownerToken,
      'POST',
      `/threads/${threadId}/replies`,
      {
        body: 'Now shorten it to ten words.',
        editIntent: 'edit_content',
        autoAi: true,
        model: 'gpt-4o',
        providerSelection: { providerType: 'plugin', providerId: 'openai' },
        allowRemoteProviderConsent: false,
      }
    );
    assert.equal(deniedReply.status, 403);
    assert.equal(
      deniedReply.json.code,
      'DOCUMENT_REMOTE_PROVIDER_CONSENT_REQUIRED'
    );
    assert.equal(deniedReply.json.data.providerLabel, 'openai');
    assert.equal(aiCalls, 1);

    const threadsAfterDeniedReply = await apiCall(
      ownerToken,
      'GET',
      `/files/${docId}/threads`
    );
    assert.equal(threadsAfterDeniedReply.status, 200);
    assert.equal(threadsAfterDeniedReply.json.data[0].messages.length, 2);
    assert.notEqual(
      threadsAfterDeniedReply.json.data[0].status,
      'ai_processing'
    );

    // 4) Explicitly consenting for that reply runs AI successfully
    const allowedReply = await apiCall(
      ownerToken,
      'POST',
      `/threads/${threadId}/replies`,
      {
        body: 'Now shorten it to ten words.',
        editIntent: 'edit_content',
        autoAi: true,
        model: 'gpt-4o',
        providerSelection: { providerType: 'plugin', providerId: 'openai' },
        allowRemoteProviderConsent: true,
      }
    );
    assert.equal(allowedReply.status, 200);
    assert.equal(aiCalls, 2);
  } finally {
    _setTestAiEditResponderForTests(null);
    if (prevPolicy === undefined)
      delete process.env.DOCUMENT_AI_ALLOW_REMOTE_PROVIDERS;
    else process.env.DOCUMENT_AI_ALLOW_REMOTE_PROVIDERS = prevPolicy;
  }
});

test('PF02 answers PDF questions, offers Word for an edit, and sends thread context on confirmation', async t => {
  const fileId = await seedDocument({
    filename: 'pdf-follow-up.pdf',
    fileType: 'pdf',
    mimeType: 'application/pdf',
    buffer: makeMinimalPdf({ withText: true }),
  });
  const opened = await apiCall(ownerToken, 'GET', `/files/${fileId}/preview`);
  const revisionId = opened.json.data.revision.id;
  _setTestAiEditResponderForTests(async () => ({
    action: 'reply',
    explanation: 'This is the original clause.',
  }));
  const openedThread = await apiCall(
    ownerToken,
    'POST',
    `/files/${fileId}/threads`,
    {
      revisionId,
      anchor: { kind: 'pdf_text', page: 1, quote: 'Original clause text' },
      body: 'What does this clause mean?',
      editIntent: 'edit_content',
      autoAi: true,
    }
  );
  assert.equal(openedThread.status, 201);
  const firstReply = openedThread.json.data.thread.messages.find(
    m => m.authorKind === 'ai'
  );
  assert.equal(firstReply.body, 'This is the original clause.');
  assert.equal(firstReply.promptKind, undefined);

  _setTestAiEditResponderForTests(async () => ({
    action: 'edit',
    explanation: 'Attempted to rewrite the table.',
    replacementText: 'A paragraph replacing the table.',
  }));
  const followUp = await apiCall(
    ownerToken,
    'POST',
    `/threads/${openedThread.json.data.thread.id}/replies`,
    {
      body: 'Replace the table with paragraphs.',
      editIntent: 'edit_content',
      autoAi: true,
    }
  );
  assert.equal(followUp.status, 200);
  assert.equal(followUp.json.data.createdRevision, null);
  assert.equal(
    followUp.json.data.thread.messages.at(-1).promptKind,
    'pdf_word_offer'
  );
  assert.equal(followUp.json.data.thread.currentRevisionId, revisionId);

  _setTestAiEditResponderForTests(null);
  const { default: chatGeneration } = await distModule(
    'services/chatGenerationService.js'
  );
  t.mock.method(chatGeneration, 'prepareGenerationTarget', async () => ({
    actualModelName: 'document-review-fixture',
    activePlugin: null,
    mergedOptions: {},
    pluginVariables: {},
  }));
  const modelCall = t.mock.method(
    chatGeneration,
    'executeNonStreaming',
    async ({ ollamaMessages, pluginMessages }) => {
      const prompt = ollamaMessages.at(-1).content;
      assert.equal(pluginMessages.at(-1).content, prompt);
      assert.match(prompt, /Earlier messages in this review thread/);
      assert.match(prompt, /Replace the table with paragraphs\./);
      assert.match(
        prompt,
        /Would you like me to convert it to a Word document/
      );
      assert.match(
        prompt,
        /Reviewer comment: Replace the table with paragraphs\./
      );
      assert.match(prompt, /Conversion is confirmed/);
      assert.match(prompt, /Original clause text/);
      assert.doesNotMatch(prompt, /"body":"có"/);
      return {
        assistantContent: JSON.stringify({
          action: 'edit',
          explanation: 'Đã đổi bảng thành các đoạn.',
          replacementText: 'Edited content exported to Word.',
        }),
      };
    }
  );
  const confirmation = await apiCall(
    ownerToken,
    'POST',
    `/threads/${openedThread.json.data.thread.id}/replies`,
    { body: 'có', editIntent: 'edit_content', autoAi: true }
  );
  assert.equal(confirmation.status, 200);
  assert.equal(modelCall.mock.callCount(), 1);
  assert.equal(confirmation.json.data.createdRevision, null);
  const generated =
    confirmation.json.data.thread.messages.at(-1).diff.generatedDocument;
  assert.equal(generated.filename, 'pdf-follow-up-edited.docx');
  const wordPreview = await apiCall(
    ownerToken,
    'GET',
    `/files/${generated.id}/preview`
  );
  assert.equal(wordPreview.status, 200);
  assert.equal(wordPreview.json.data.format, 'docx');
  assert.ok(
    wordPreview.json.data.docx.blocks.some(
      block => block.text === 'Edited content exported to Word.'
    )
  );
  const pdfAfter = await apiCall(ownerToken, 'GET', `/files/${fileId}/preview`);
  assert.equal(pdfAfter.json.data.revision.id, revisionId);
  assert.match(
    pdfAfter.json.data.pdf.pages[0].textSnippet,
    /Original clause text/
  );
  modelCall.mock.mockImplementation(async () => ({
    assistantContent: JSON.stringify({
      action: 'reply',
      explanation: 'Already converted.',
    }),
  }));
  const repeated = await apiCall(
    ownerToken,
    'POST',
    `/threads/${openedThread.json.data.thread.id}/replies`,
    { body: 'có', editIntent: 'edit_content', autoAi: true }
  );
  assert.equal(repeated.status, 200);
  assert.equal(
    repeated.json.data.thread.messages.filter(
      message => message.diff?.generatedDocument
    ).length,
    1
  );
});

test('create_document builtin tool generates and attaches DOCX and PDF files', async () => {
  const [{ executeBuiltinTool }, { default: documentService }] =
    await Promise.all([
      distModule('services/builtinToolsService.js'),
      distModule('services/documentService.js'),
    ]);

  const createdAttachments = [];
  const docxRes = await executeBuiltinTool(
    'create_document',
    {
      filename: 'project-plan.docx',
      format: 'docx',
      title: 'Project Plan',
      content: '# Overview\n\n- Task 1\n- Task 2',
    },
    { actor: ownerActor, createdAttachments }
  );
  assert.equal(docxRes.isError, false);

  const pdfRes = await executeBuiltinTool(
    'create_document',
    {
      filename: 'project-summary.pdf',
      format: 'pdf',
      title: 'Summary',
      content: 'Thong tin tom tat do an.',
    },
    { actor: ownerActor, createdAttachments }
  );
  assert.equal(pdfRes.isError, false);

  assert.equal(createdAttachments.length, 2);
  assert.equal(createdAttachments[0].filename, 'project-plan.docx');
  assert.equal(createdAttachments[1].filename, 'project-summary.pdf');

  const storedDocx = await documentService.getDocument(
    createdAttachments[0].id,
    OWNER
  );
  assert.ok(storedDocx);
});
