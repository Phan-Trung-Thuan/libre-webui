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

import { expect, test } from '@playwright/test';
import { mockLibreWebUiApi } from './lib/mockApi';

function makeMultiPagePdfBytes(pageCount: number): Buffer {
  // Objects: 1 = Catalog, 2 = Pages, 3 = Font Helvetica, then 2 objs per page
  const pageIds: number[] = [];
  const objects: string[] = [];
  let nextObjId = 4;
  for (let i = 1; i <= pageCount; i++) {
    const pageObjId = nextObjId++;
    const contentObjId = nextObjId++;
    pageIds.push(pageObjId);
    const stream = `BT /F1 14 Tf 72 720 Td (Page ${i} content sample) Tj ET`;
    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentObjId} 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n`
    );
    objects.push(
      `${contentObjId} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`
    );
  }
  const allObjs: Array<{ id: number; body: string }> = [
    { id: 1, body: '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' },
    {
      id: 2,
      body: `2 0 obj\n<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>\nendobj\n`,
    },
    {
      id: 3,
      body: '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    },
    ...objects.map((body, idx) => ({ id: idx + 4, body })),
  ].sort((a, b) => a.id - b.id);

  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of allObjs) {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += obj.body;
  }
  const xrefOffset = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'utf8');
}

test('dropping a file attaches in composer, clears drop overlay, moves card onto sent user message, and omits history rail', async ({
  page,
}) => {
  const session = {
    id: 'drag-active-session',
    title: 'Active Drag Test',
    model: 'llama3.2:3b',
    createdAt: 1_710_000_000_000,
    updatedAt: 1_710_000_100_000,
    messages: [
      {
        id: 'm1',
        role: 'user' as const,
        content: 'Initial prompt',
        timestamp: 1_710_000_010_000,
      },
      {
        id: 'm2',
        role: 'assistant' as const,
        content: 'Ready when you are.',
        timestamp: 1_710_000_020_000,
      },
    ],
  };

  await mockLibreWebUiApi(page, {
    sessions: [session],
  });

  const uploadedDocs: Array<{
    id: string;
    filename: string;
    fileType: string;
    size: number;
    sessionId: string;
    uploadedAt: number;
  }> = [];
  let uploadCalls = 0;

  await page.route('**/api/documents**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const pathname = url.pathname;

    if (req.method() === 'POST' && pathname.endsWith('/documents/upload')) {
      uploadCalls += 1;
      const doc = {
        id: 'doc-drag-1',
        filename: 'brief.txt',
        fileType: 'txt',
        size: 128,
        sessionId: session.id,
        uploadedAt: Date.now(),
      };
      uploadedDocs.splice(0, uploadedDocs.length, doc);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: doc }),
      });
      return;
    }

    if (req.method() === 'GET' && pathname.endsWith('/documents')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: uploadedDocs }),
      });
      return;
    }

    await route.fallback();
  });

  await page.goto(`/c/${session.id}`);
  const composer = page.locator('[data-composer-box]');
  await expect(composer).toBeVisible();

  // Conversation history rail must not be rendered
  await expect(page.getByLabel('Conversation history')).toHaveCount(0);

  const dataTransfer = await page.evaluateHandle(() => {
    const dt = new DataTransfer();
    dt.items.add(
      new File(['hello world'], 'brief.txt', { type: 'text/plain' })
    );
    return dt;
  });

  await composer.dispatchEvent('dragenter', { dataTransfer });
  await composer.dispatchEvent('dragover', { dataTransfer });
  await expect(page.getByTestId('chat-drop-overlay')).toBeVisible();

  await composer.dispatchEvent('drop', { dataTransfer });

  await expect(
    composer.getByTestId('composer-doc-card-doc-drag-1')
  ).toBeVisible();
  await expect(page.getByTestId('chat-drop-overlay')).not.toBeVisible();
  expect(uploadCalls).toBe(1);

  // Sending the message moves the card from composer onto the sent user message bubble
  const textarea = composer.locator('textarea');
  await textarea.fill('tóm tắt');
  await composer.getByRole('button', { name: 'Send message' }).click();

  await expect(
    composer.getByTestId('composer-doc-card-doc-drag-1')
  ).toHaveCount(0);
  await expect(page.getByTestId('message-doc-card-doc-drag-1')).toBeVisible();
});

test('PF02 comment and reply require explicit per-action remote provider consent when using a remote model', async ({
  page,
}) => {
  const fileId = 'doc-remote-1';
  const docSummary = {
    id: fileId,
    filename: 'contract.docx',
    fileType: 'txt',
    size: 512,
  };

  const session = {
    id: 'pf02-consent-session',
    title: 'Remote Review Policy Test',
    model: 'gpt-4o',
    createdAt: 1_710_000_000_000,
    updatedAt: 1_710_000_100_000,
    messages: [
      {
        id: 'm-user-att',
        role: 'user' as const,
        content: 'Review contract',
        timestamp: 1_710_000_050_000,
        providerMetadata: {
          attachments: [docSummary],
        },
      },
    ],
  };

  await mockLibreWebUiApi(page, {
    sessions: [session],
    models: [
      {
        name: 'gpt-4o',
        size: 0,
        digest: 'remote-plugin',
        modified_at: '2026-12-05T00:00:00Z',
        isPlugin: true,
        pluginId: 'openai',
        pluginName: 'OpenAI',
        details: {
          format: 'api',
          family: 'gpt-4o',
          families: ['gpt-4o'],
          parameter_size: 'cloud',
          quantization_level: 'api',
        },
      },
    ],
  });

  const revision1 = {
    id: 'rev-1',
    fileId,
    sourceKind: 'document',
    revisionNumber: 1,
    parentRevisionId: null,
    mimeType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    filename: 'contract.docx',
    sizeBytes: 512,
    sha256: 'abc123',
    createdByUserId: 'admin',
    createdByKind: 'user',
    summary: 'Initial version',
    diff: null,
    createdAt: 1_710_000_050_000,
  };

  const threadsState: Array<Record<string, unknown>> = [];
  const createPayloads: Array<Record<string, unknown>> = [];
  const replyPayloads: Array<Record<string, unknown>> = [];

  await page.route('**/api/document-review/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;

    if (req.method() === 'GET' && path.endsWith(`/files/${fileId}/preview`)) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: {
            fileId,
            sourceKind: 'document',
            filename: 'contract.docx',
            mimeType: revision1.mimeType,
            format: 'docx',
            revision: revision1,
            revisions: [revision1],
            access: {
              canRead: true,
              canWrite: true,
              canResolve: true,
              mode: 'edit',
              isLocked: false,
              lock: null,
              lockBlocked: false,
              permissionReason: null,
            },
            docx: {
              blocks: [
                {
                  id: 'b1',
                  kind: 'paragraph',
                  text: 'Delivery deadline is Friday afternoon.',
                  paragraphIndex: 0,
                },
              ],
              outline: [],
            },
          },
        }),
      });
      return;
    }

    if (req.method() === 'GET' && path.endsWith(`/files/${fileId}/threads`)) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: threadsState }),
      });
      return;
    }

    if (req.method() === 'POST' && path.endsWith(`/files/${fileId}/threads`)) {
      const body = JSON.parse(req.postData() || '{}') as Record<
        string,
        unknown
      >;
      createPayloads.push(body);
      if (body.autoAi !== false && body.allowRemoteProviderConsent !== true) {
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({
            success: false,
            code: 'DOCUMENT_REMOTE_PROVIDER_CONSENT_REQUIRED',
            error:
              'Sending document excerpts to remote provider "OpenAI" requires explicit remote data policy consent.',
            data: { providerLabel: 'OpenAI' },
          }),
        });
        return;
      }

      const thread = {
        id: 'thread-1',
        fileId,
        revisionId: revision1.id,
        currentRevisionId: revision1.id,
        anchorKind: 'docx_text',
        anchor: body.anchor,
        anchorStatus: 'attached',
        conflictDetail: null,
        editIntent: body.editIntent || 'edit_content',
        status: 'open',
        createdByUserId: 'admin',
        resolvedByUserId: null,
        resolvedAt: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [
          {
            id: 'msg-user-1',
            threadId: 'thread-1',
            authorUserId: 'admin',
            authorKind: 'user',
            body: body.body,
            mentionsAi: true,
            targetRevisionId: null,
            diff: null,
            createdAt: Date.now(),
          },
          {
            id: 'msg-ai-1',
            threadId: 'thread-1',
            authorUserId: null,
            authorKind: 'ai',
            body: 'AI reviewed the deadline note.',
            mentionsAi: false,
            targetRevisionId: null,
            diff: null,
            createdAt: Date.now(),
          },
        ],
      };
      threadsState.splice(0, threadsState.length, thread);
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: { thread, createdRevision: null },
        }),
      });
      return;
    }

    if (req.method() === 'POST' && path.endsWith('/threads/thread-1/replies')) {
      const body = JSON.parse(req.postData() || '{}') as Record<
        string,
        unknown
      >;
      replyPayloads.push(body);
      if (body.autoAi !== false && body.allowRemoteProviderConsent !== true) {
        await route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({
            success: false,
            code: 'DOCUMENT_REMOTE_PROVIDER_CONSENT_REQUIRED',
            error:
              'Sending document excerpts to remote provider "OpenAI" requires explicit remote data policy consent.',
            data: { providerLabel: 'OpenAI' },
          }),
        });
        return;
      }

      const existing = threadsState[0] as {
        messages: Array<Record<string, unknown>>;
      };
      existing.messages.push({
        id: 'msg-user-2',
        threadId: 'thread-1',
        authorUserId: 'admin',
        authorKind: 'user',
        body: body.body,
        mentionsAi: true,
        targetRevisionId: null,
        diff: null,
        createdAt: Date.now(),
      });
      existing.messages.push({
        id: 'msg-ai-2',
        threadId: 'thread-1',
        authorUserId: null,
        authorKind: 'ai',
        body: 'AI processed follow-up.',
        mentionsAi: false,
        targetRevisionId: null,
        diff: null,
        createdAt: Date.now(),
      });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: { thread: existing, createdRevision: null },
        }),
      });
      return;
    }

    await route.fallback();
  });

  await page.goto(`/c/${session.id}`);
  await page.getByTestId(`message-doc-card-${fileId}`).click();
  await expect(page.getByTestId('document-preview-panel')).toBeVisible();

  await page
    .getByTestId('docx-block-b1')
    .getByRole('textbox')
    .press('Control+A');
  await page.getByTestId('drive-add-comment-fab').click();

  const composer = page.getByTestId('drive-comment-composer');
  const draftInput = composer.locator('textarea');
  await draftInput.fill('Tighten delivery clause');
  await page.getByTestId('create-thread-submit').click();

  // Initial create must not pre-approve remote consent and must trigger modal
  expect(createPayloads).toHaveLength(1);
  expect(createPayloads[0]?.allowRemoteProviderConsent).toBe(false);
  const dialog = page.getByTestId('remote-provider-consent-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('OpenAI');

  // Cancel preserves draft and does not send another request
  await page.getByTestId('remote-consent-cancel').click();
  await expect(dialog).not.toBeVisible();
  await expect(draftInput).toHaveValue('Tighten delivery clause');
  expect(createPayloads).toHaveLength(1);

  // Confirm retries with allowRemoteProviderConsent: true and posts thread
  await page.getByTestId('create-thread-submit').click();
  await expect(dialog).toBeVisible();
  await page.getByTestId('remote-consent-confirm').click();
  await expect(dialog).not.toBeVisible();

  expect(createPayloads).toHaveLength(3);
  expect(createPayloads[2]?.allowRemoteProviderConsent).toBe(true);
  await expect(page.getByText('AI reviewed the deadline note.')).toBeVisible();

  // Follow-up reply on the same thread must prompt consent again (not cached across actions)
  const replyInput = page.getByPlaceholder('Reply...');
  await replyInput.fill('Specify 5pm UTC');
  await replyInput.press('Enter');

  expect(replyPayloads).toHaveLength(1);
  expect(replyPayloads[0]?.allowRemoteProviderConsent).toBe(false);
  await expect(dialog).toBeVisible();

  await page.getByTestId('remote-consent-confirm').click();
  await expect(dialog).not.toBeVisible();
  expect(replyPayloads).toHaveLength(2);
  expect(replyPayloads[1]?.allowRemoteProviderConsent).toBe(true);
  await expect(page.getByText('AI processed follow-up.')).toBeVisible();
});

test('PDF preview scrolls across pages and keeps comment controls tied to a new selection', async ({
  page,
}) => {
  const pdfFileId = 'doc-pdf-nav-1';
  const pdfBytes = makeMultiPagePdfBytes(3);
  const docSummary = {
    id: pdfFileId,
    filename: 'spec.pdf',
    fileType: 'pdf',
    size: pdfBytes.length,
  };

  const session = {
    id: 'pdf-nav-session',
    title: 'PDF Nav Test',
    model: 'llama3.2:3b',
    createdAt: 1_710_000_000_000,
    updatedAt: 1_710_000_100_000,
    messages: [
      {
        id: 'm-pdf-user',
        role: 'user' as const,
        content: 'Check this PDF',
        timestamp: 1_710_000_050_000,
        providerMetadata: {
          attachments: [docSummary],
        },
      },
    ],
  };

  await mockLibreWebUiApi(page, { sessions: [session] });
  let pdfThreads: unknown[] = [];

  await page.route('**/api/document-review/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    if (req.method() === 'GET' && p.endsWith(`/files/${pdfFileId}/preview`)) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: {
            fileId: pdfFileId,
            sourceKind: 'document',
            filename: 'spec.pdf',
            mimeType: 'application/pdf',
            format: 'pdf',
            revision: {
              id: 'rev-pdf-1',
              fileId: pdfFileId,
              sourceKind: 'document',
              revisionNumber: 1,
              parentRevisionId: null,
              mimeType: 'application/pdf',
              filename: 'spec.pdf',
              sizeBytes: pdfBytes.length,
              sha256: 'def456',
              createdByUserId: 'admin',
              createdByKind: 'user',
              summary: 'Initial',
              diff: null,
              createdAt: 1_710_000_050_000,
            },
            revisions: [],
            access: {
              canRead: true,
              canWrite: true,
              canResolve: true,
              mode: 'edit',
              isLocked: false,
              lock: null,
              lockBlocked: false,
              permissionReason: null,
            },
            pdf: {
              pageCount: 3,
              hasTextLayer: true,
              pages: [
                {
                  pageNumber: 1,
                  width: 612,
                  height: 792,
                  textSnippet: 'Page 1 content sample',
                  hasText: true,
                },
                {
                  pageNumber: 2,
                  width: 612,
                  height: 792,
                  textSnippet: 'Page 2 content sample',
                  hasText: true,
                },
                {
                  pageNumber: 3,
                  width: 612,
                  height: 792,
                  textSnippet: 'Page 3 content sample',
                  hasText: true,
                },
              ],
            },
          },
        }),
      });
      return;
    }
    if (
      req.method() === 'GET' &&
      p.endsWith(`/files/${pdfFileId}/revisions/rev-pdf-1/raw`)
    ) {
      await route.fulfill({
        status: 200,
        contentType: 'application/pdf',
        body: pdfBytes,
      });
      return;
    }
    if (req.method() === 'GET' && p.endsWith(`/files/${pdfFileId}/threads`)) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: pdfThreads }),
      });
      return;
    }
    if (req.method() === 'POST' && p.endsWith(`/files/${pdfFileId}/threads`)) {
      const { anchor, body } = req.postDataJSON();
      expect(anchor).toMatchObject({ kind: 'pdf_text', page: 3 });
      const thread = {
        id: 'pdf-thread-one',
        status: 'open',
        anchor,
        messages: [
          {
            id: 'pdf-message-one',
            authorKind: 'user',
            body,
            createdAt: Date.now(),
          },
          {
            id: 'pdf-message-offer',
            authorKind: 'ai',
            body: 'Word offer fallback',
            promptKind: 'pdf_word_offer',
            createdAt: Date.now(),
          },
        ],
      };
      pdfThreads = [thread];
      await route.fulfill({
        status: 201,
        json: { success: true, data: { thread, createdRevision: null } },
      });
      return;
    }
    await route.fallback();
  });

  await page.goto(`/c/${session.id}`);
  await page.getByTestId(`message-doc-card-${pdfFileId}`).click();

  const panel = page.getByTestId('document-preview-panel');
  await expect(panel).toBeVisible();

  const composer = page.locator('[data-composer-box]').last();
  await composer.evaluate(el => {
    (el as HTMLElement).style.width = '255px';
  });
  const modelRow = composer.getByTestId('composer-model-send');
  await expect(
    modelRow.getByRole('button', { name: 'Send message' })
  ).toBeVisible();
  const composerBox = (await composer.boundingBox())!;
  const rowBox = (await modelRow.boundingBox())!;
  expect(rowBox.x + rowBox.width).toBeLessThanOrEqual(
    composerBox.x + composerBox.width
  );
  const modelPicker = (await modelRow
    .getByRole('button', { expanded: false })
    .boundingBox())!;
  const send = (await modelRow
    .getByRole('button', { name: 'Send message' })
    .boundingBox())!;
  expect(modelPicker.x + modelPicker.width).toBeLessThanOrEqual(send.x);
  expect(Math.abs(modelPicker.y - send.y)).toBeLessThan(5);

  const pageSelect = panel.getByTestId('pdf-page-select');
  await expect(pageSelect).toBeVisible();
  await expect(pageSelect).toHaveValue('1');
  await expect(panel.locator('[data-pdf-page]')).toHaveCount(3);
  const scroller = panel.getByTestId('pdf-scroll-area');
  await scroller.evaluate(el => {
    el.scrollTop = el.querySelector<HTMLElement>(
      '[data-pdf-page="2"]'
    )!.offsetTop;
  });
  await expect(pageSelect).toHaveValue('2');
  await pageSelect.fill('3');
  await pageSelect.press('Enter');
  await expect(pageSelect).toHaveValue('3');

  const thirdPage = panel.locator('[data-pdf-page="3"]');
  const text = thirdPage.locator('.textLayer span').first();
  await expect(text).toBeVisible();
  const addComment = panel.getByTestId('drive-add-comment-fab');
  await text.evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await expect(addComment).toBeVisible();
  await expect(panel.getByTestId('pdf-region-highlight')).toHaveCount(0);
  await addComment.click();
  await panel
    .getByPlaceholder('Comment or ask AI to edit...')
    .fill('Check page three');
  await panel.getByTestId('create-thread-submit').click();
  const thread = panel.getByTestId('thread-card-pdf-thread-one');
  await expect(thread).toContainText('Check page three');
  await expect(thread).toContainText(
    'Would you like me to convert it to a Word document'
  );
  await expect(addComment).toBeHidden();
  await thread.click();
  await expect(addComment).toBeHidden();

  await panel.getByRole('button', { name: 'Select region' }).click();
  const visiblePage = await thirdPage.boundingBox();
  expect(visiblePage).toBeTruthy();
  const { x, y, width } = visiblePage!;
  await page.mouse.move(x + width * 0.3, y + 85);
  await page.mouse.down();
  await page.mouse.move(x + width * 0.5, y + 150);
  await page.mouse.up();
  const highlight = thirdPage.getByTestId('pdf-region-highlight');
  await expect(addComment).toBeVisible();
  await expect(highlight).toHaveCSS('border-top-width', '0px');
  await expect(highlight).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('Excel drafts stream in the right review panel and reasoning starts collapsed', async ({
  page,
}) => {
  const session = {
    id: 'stream-document',
    title: 'New Chat',
    model: 'llama3.2:3b',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [
      {
        id: 'system-hidden',
        role: 'system' as const,
        content: 'Test private system instructions',
        timestamp: Date.now(),
      },
    ],
  };
  const document = {
    id: 'draft-file-saved',
    filename: 'spreadsheet.xlsx',
    fileType: 'xlsx',
  };
  await mockLibreWebUiApi(page, {
    sessions: [session],
    chatStream: {
      chunks: [
        '| Provider | API |\n| --- | --- |\n',
        '| Google Drive | files.list |',
      ],
      documentFilename: document.filename,
      thinking: 'Planning the document structure.',
      queuedTitle: 'Document design',
      completedDocument: document,
      chunkDelayMs: 700,
      completionDelayMs: 1800,
    },
  });
  await page.route(`**/api/document-review/files/${document.id}/**`, route =>
    route.fulfill({
      json: {
        success: true,
        data: new URL(route.request().url()).pathname.endsWith('/preview')
          ? {
              fileId: document.id,
              sourceKind: 'document',
              filename: document.filename,
              format: 'xlsx',
              mimeType:
                'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
              revision: { id: 'design-v1', revisionNumber: 1 },
              revisions: [],
              access: { canRead: true, canWrite: true },
              xlsx: {
                sheets: [
                  {
                    name: 'Sheet1',
                    sheetPath: 'xl/worksheets/sheet1.xml',
                    rows: 1,
                    cols: 2,
                    cells: {
                      A1: { ref: 'A1', value: 'Google Drive', type: 'string' },
                      B1: { ref: 'B1', value: 'files.list', type: 'string' },
                    },
                  },
                ],
              },
            }
          : [],
      },
    })
  );
  const suggestion =
    'Please propose the detailed deployment architecture with observability controls for the application';
  await page.route(`**/api/chat/sessions/${session.id}/followups`, route =>
    route.fulfill({
      json: { success: true, data: { suggestions: [suggestion] } },
    })
  );
  await page.goto(`/c/${session.id}`);
  await expect(page.getByText('Test private system instructions')).toHaveCount(
    0
  );
  await expect(page.getByTestId('chat-scroll-viewport')).toHaveCSS(
    'mask-image',
    'none'
  );
  const composer = page.locator('[data-composer-box]');
  await composer
    .locator('textarea')
    .fill('hãy liệt kê các api cần thiết thành 1 file excel để so sánh');
  await composer.getByRole('button', { name: 'Send message' }).click();

  const draft = page.getByTestId('document-stream-draft');
  await expect(draft).toContainText('Provider');
  await expect(
    page
      .getByTestId('sidebar-session-scroll-region')
      .getByText('Document design', { exact: true })
  ).toBeVisible();
  const thinking = page.getByTestId('thinking-toggle');
  await expect(thinking).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('thinking-content')).toBeHidden();
  await thinking.click();
  await expect(page.getByTestId('thinking-content')).toContainText(
    'Planning the document structure.'
  );
  await expect(draft).toContainText('files.list');
  await expect(draft).toHaveCount(0);
  await expect(
    page.getByTestId('chat-assistant-avatar').locator('img')
  ).toHaveAttribute('src', '/provider-logos/openai.svg');
  await expect(
    page.getByTestId('document-preview-panel').getByTestId('xlsx-cell-B1')
  ).toHaveValue('files.list');
  await expect(
    page.getByTestId(`message-doc-card-${document.id}`)
  ).toBeVisible();
  await expect(
    page.getByText('Here is the document you requested.', { exact: true })
  ).toBeVisible();
  const followUp = page
    .getByTestId('follow-up-suggestions')
    .getByRole('button', {
      name: 'detailed deployment architecture with observability controls',
      exact: true,
    });
  await expect(followUp).toHaveAttribute('title', suggestion);
  await followUp.click();
  await expect(page.getByText(suggestion, { exact: true })).toBeVisible();
});

test('Word paragraphs and Excel cells can be saved directly from Review', async ({
  page,
}) => {
  const docs = [
    { id: 'manual-word', filename: 'notes.docx', fileType: 'docx' },
    { id: 'manual-excel', filename: 'budget.xlsx', fileType: 'xlsx' },
  ];
  const session = {
    id: 'manual-office',
    title: 'Manual Office',
    model: 'llama3.2:3b',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [
      {
        id: 'office-files',
        role: 'user' as const,
        content: 'Office files',
        timestamp: Date.now(),
        providerMetadata: { attachments: docs },
      },
    ],
  };
  await mockLibreWebUiApi(page, { sessions: [session] });
  let word = 'First paragraph';
  let secondWord = 'Second paragraph';
  let cell = 'Old value';
  let secondCell = '';
  const saves: Array<Record<string, unknown>> = [];

  await page.route('**/api/document-review/files/manual-*/**', async route => {
    const { pathname } = new URL(route.request().url());
    const isWord = pathname.includes('/manual-word/');
    const doc = docs[isWord ? 0 : 1];
    const save =
      route.request().method() === 'POST' && pathname.endsWith('/revisions');
    if (save) {
      const { officeEdit } = route.request().postDataJSON();
      saves.push(officeEdit);
      if (isWord) {
        word = officeEdit.paragraphs['p-0'] ?? word;
        secondWord = officeEdit.paragraphs['p-1'] ?? secondWord;
      } else if (officeEdit.kind === 'xlsx_autosave') {
        for (const change of officeEdit.cells) {
          if (change.sheetName === 'Budget') cell = change.value;
          else secondCell = change.value;
        }
      }
    }
    const revision = {
      id: `${doc.id}-v${saves.length + 1}`,
      revisionNumber: saves.length + 1,
    };
    const preview = {
      fileId: doc.id,
      filename: doc.filename,
      sourceKind: 'document',
      format: doc.fileType,
      access: { canRead: true, canWrite: true, lockBlocked: false },
      revision,
      revisions: [revision],
      ...(isWord
        ? {
            docx: {
              outline: [],
              blocks: [
                { id: 'p-0', kind: 'paragraph', text: word },
                { id: 'p-1', kind: 'paragraph', text: secondWord },
              ],
            },
          }
        : {
            xlsx: {
              sheets: [
                {
                  name: 'Budget',
                  rows: 1,
                  cols: 1,
                  cells: { A1: { ref: 'A1', value: cell, type: 'string' } },
                },
                {
                  name: 'Summary',
                  rows: 1,
                  cols: 1,
                  cells: {
                    A1: { ref: 'A1', value: secondCell, type: 'string' },
                  },
                },
              ],
            },
          }),
    };
    await route.fulfill({
      status: save ? 201 : 200,
      json: {
        success: true,
        data: save
          ? { preview, revision }
          : pathname.endsWith('/preview')
            ? preview
            : [],
      },
    });
  });

  await page.goto(`/c/${session.id}`);
  await page.getByTestId('message-doc-card-manual-word').click();
  const panel = page.getByTestId('document-preview-panel');
  const first = panel.getByTestId('docx-block-p-0').getByRole('textbox');
  const second = panel.getByTestId('docx-block-p-1').getByRole('textbox');
  await first.click({ position: { x: 28, y: 9 } });
  await expect(first).toHaveValue('First paragraph');
  expect(
    await first.evaluate((input: HTMLTextAreaElement) => input.selectionStart)
  ).toBeGreaterThan(0);
  expect(
    await first.evaluate((input: HTMLTextAreaElement) => input.selectionStart)
  ).toBeLessThan('First paragraph'.length);
  await expect(
    panel.getByRole('button', { name: 'Save', exact: true })
  ).toHaveCount(0);
  await page.clock.install();
  await first.fill('Updated paragraph');
  await page.clock.runFor(2000);
  expect(saves).toHaveLength(0);
  await second.fill('Second change\nNext line');
  await page.clock.runFor(2400);
  expect(saves).toHaveLength(0);
  await page.clock.runFor(600);
  await expect.poll(() => saves.length).toBe(1);
  await expect(second).toHaveValue('Second change\nNext line');

  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByTestId('message-doc-card-manual-excel').click();
  const gridCell = panel.getByTestId('xlsx-cell-A1');
  await gridCell.click({ position: { x: 25, y: 10 } });
  expect(
    await gridCell.evaluate((input: HTMLInputElement) => input.selectionStart)
  ).toBeGreaterThan(0);
  expect(
    await gridCell.evaluate((input: HTMLInputElement) => input.selectionStart)
  ).toBeLessThan('Old value'.length);
  await expect(gridCell).toBeFocused();
  await expect(gridCell).toHaveValue('Old value');
  await gridCell.fill('');
  await page.clock.runFor(2000);
  expect(saves).toHaveLength(1);
  await panel.getByRole('button', { name: 'Summary', exact: true }).click();
  await gridCell.fill('New value');
  await page.clock.runFor(2400);
  expect(saves).toHaveLength(1);
  await page.clock.runFor(600);
  await expect.poll(() => saves.length).toBe(2);
  await expect(gridCell).toHaveValue('New value');
  await expect(gridCell).toBeFocused();
  await panel.getByRole('button', { name: 'Budget', exact: true }).click();
  await expect(gridCell).toHaveValue('');
  await panel.getByTestId('xlsx-column-B').click({ button: 'right' });
  await panel
    .getByTestId('xlsx-structure-actions')
    .getByRole('button', { name: 'Insert', exact: true })
    .click();
  await expect.poll(() => saves.length).toBe(3);
  expect(saves).toEqual([
    {
      kind: 'docx_autosave',
      baseRevisionId: 'manual-word-v1',
      value: '',
      paragraphs: {
        'p-0': 'Updated paragraph',
        'p-1': 'Second change\nNext line',
      },
    },
    {
      kind: 'xlsx_autosave',
      baseRevisionId: 'manual-excel-v2',
      value: '',
      cells: [
        { sheetName: 'Budget', cell: 'A1', value: '' },
        { sheetName: 'Summary', cell: 'A1', value: 'New value' },
      ],
    },
    {
      kind: 'xlsx_structure',
      baseRevisionId: 'manual-excel-v3',
      sheetName: 'Budget',
      cell: 'B1',
      value: '',
      axis: 'column',
      action: 'insert',
    },
  ]);
});
