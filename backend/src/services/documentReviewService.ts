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

import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type {
  ChatMessage,
  ChatProviderSelection,
  OllamaChatMessage,
} from '../types/index.js';
import type { Document } from '../storageMappers.js';
import type {
  CreateDocumentCommentInput,
  DocumentAccessSummary,
  DocumentAnchor,
  DocumentAnchorKind,
  DocumentCommentActionResult,
  DocumentCommentMessageView,
  DocumentCommentThreadView,
  DocumentEditDiffView,
  DocumentEditIntent,
  DocumentLockView,
  DocumentPreviewFormat,
  DocumentPreviewPayload,
  DocumentReviewSourceKind,
  DocumentRevisionView,
  ReplyDocumentCommentInput,
} from '../types/documentReview.js';
import type {
  DocumentReviewRepository,
  StoredDocumentCommentMessage,
  StoredDocumentCommentThread,
  StoredDocumentLock,
  StoredDocumentRevision,
} from '../persistence/extensionTypes.js';
import { getPersistence } from '../persistence/index.js';
import { getCoordinator } from '../platform/coordination/service.js';
import { getPlatformStorageRuntime } from '../platform/storage/index.js';
import {
  BlobNotFoundError,
  type BlobByteRange,
} from '../platform/storage/blobStore.js';
import { extractDocumentContentByType } from '../utils/documentExtraction.js';
import storageService from '../storage.js';
import { authorize, type AuthzActor } from './authorizationService.js';
import chatGenerationService, {
  type GenerationTarget,
} from './chatGenerationService.js';
import {
  applyDocxEdit,
  applyManualDocxEdit,
  applyManualDocxAutosave,
  applyImageEdit,
  applyMarkdownOrHtmlEdit,
  applyPptxEdit,
  applyXlsxRangeEdit,
  applyXlsxSheetEdits,
  applyXlsxStructureEdit,
  DocumentConversionError,
  expandCellRange,
  extractPdfPagesForWord,
  parseDocumentPreview,
  parseCellRef,
  resolvePreviewFormat,
  tryReanchor,
  type AppliedDocumentEditResult,
  type ParsedPreviewSections,
  type XlsxCellUpdateSpec,
} from './documentEditEngine.js';
import documentService from './documentService.js';
import { generateDocumentBuffer } from './documentGeneratorService.js';
import { encryptionService } from './encryptionService.js';
import { recordAuditEvent } from './securityAuditService.js';
import workRuntimeService from './workRuntimeService.js';
import workTaskService from './workTaskService.js';

const DOCUMENT_SOURCE_BLOB_PURPOSE = 'document.source';
const REVISION_BLOB_PURPOSE = 'document.review.revision';
const WORK_FILE_ID_PREFIX = 'work:';
const ARTIFACT_FILE_ID_PREFIX = 'artifact:';

export interface AiEditPromptContext {
  fileId: string;
  filename: string;
  format: DocumentPreviewFormat;
  mimeType: string;
  revisionId: string;
  anchor: DocumentAnchor;
  instruction: string;
  editIntent: DocumentEditIntent;
  selectedContent: string;
  surroundingContext: string;
  history: DocumentCommentMessageView[];
  model?: string;
  providerSelection?: ChatProviderSelection;
}

export interface AiEditResponderOutput {
  action?: 'edit' | 'reply';
  explanation: string;
  summary?: string;
  replacementText?: string;
  cellUpdates?: Record<string, XlsxCellUpdateSpec>;
  editedBytes?: Buffer;
  editedMimeType?: string;
  providerLabel?: string;
}

export type TestAiEditResponder = (
  ctx: AiEditPromptContext
) => Promise<AiEditResponderOutput>;

let testAiEditResponder: TestAiEditResponder | null = null;

/**
 * Registers a deterministic responder for unit/integration tests so CI can test
 * two-user concurrent edits, layout checks, and OOXML/image round-trips without a live LLM.
 */
export const _setTestAiEditResponderForTests = (
  responder: TestAiEditResponder | null
): void => {
  testAiEditResponder = responder;
};

export class DocumentReviewError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode = 400,
    code = 'DOCUMENT_REVIEW_ERROR',
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'DocumentReviewError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

interface ResolvedDocumentTarget {
  fileId: string;
  sourceKind: DocumentReviewSourceKind;
  ownerUserId: string;
  filename: string;
  mimeType: string;
  format: DocumentPreviewFormat;
  access: DocumentAccessSummary;
  document?: Document;
  workTaskId?: string;
  workPath?: string;
  workUpdatedAt?: number;
  initialBytes?: Buffer;
}

function repo(): DocumentReviewRepository {
  return getPersistence(encryptionService).repositories.extensions
    .documentReview;
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function defaultMimeForFormat(
  format: DocumentPreviewFormat,
  fallbackFilename?: string
): string {
  const ext = fallbackFilename?.split('.').pop()?.toLowerCase() ?? '';
  switch (format) {
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case 'pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    case 'pdf':
      return 'application/pdf';
    case 'image':
      if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
      if (ext === 'webp') return 'image/webp';
      return 'image/png';
    case 'markdown':
      return 'text/markdown';
    case 'html':
      return 'text/html';
    default:
      return 'text/plain; charset=utf-8';
  }
}

function parseJsonSafe<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function mapRevisionView(row: StoredDocumentRevision): DocumentRevisionView {
  return {
    id: row.id,
    fileId: row.file_id,
    sourceKind: row.source_kind,
    revisionNumber: row.revision_number,
    parentRevisionId: row.parent_revision_id,
    mimeType: row.mime_type,
    filename: row.filename,
    sizeBytes: row.size_bytes,
    sha256: row.sha256,
    createdByUserId: row.created_by_user_id,
    createdByKind: row.created_by_kind,
    summary: row.summary,
    diff: parseJsonSafe<DocumentEditDiffView>(row.diff_json),
    createdAt: row.created_at,
  };
}

function mapLockView(row: StoredDocumentLock | null): DocumentLockView | null {
  if (!row) return null;
  if (row.expires_at !== null && row.expires_at <= Date.now()) {
    return null;
  }
  return {
    fileId: row.file_id,
    lockedByUserId: row.locked_by_user_id,
    reason: row.reason,
    lockedAt: row.locked_at,
    expiresAt: row.expires_at,
  };
}

const PDF_WORD_OFFER =
  'I can review this PDF here. Would you like me to convert it to a Word document and make the requested changes there?';
const CONFIRMS_WORD =
  /^(?:có|đồng ý|được|ok(?:ay)?|yes|confirm|chuyển sang word)[.!\s]*$/iu;

function mapMessageView(
  row: StoredDocumentCommentMessage
): DocumentCommentMessageView {
  return {
    id: row.id,
    threadId: row.thread_id,
    authorUserId: row.author_user_id,
    authorKind: row.author_kind,
    body: row.body,
    ...(row.author_kind === 'ai' && row.body === PDF_WORD_OFFER
      ? { promptKind: 'pdf_word_offer' as const }
      : {}),
    mentionsAi: row.mentions_ai === 1,
    targetRevisionId: row.target_revision_id,
    diff: parseJsonSafe<DocumentEditDiffView>(row.diff_json),
    createdAt: row.created_at,
  };
}

function mapThreadView(
  row: StoredDocumentCommentThread,
  messages: StoredDocumentCommentMessage[]
): DocumentCommentThreadView {
  const anchor = parseJsonSafe<DocumentAnchor>(row.anchor_json) ?? {
    kind: row.anchor_kind as DocumentAnchorKind,
  };
  return {
    id: row.id,
    fileId: row.file_id,
    revisionId: row.revision_id,
    currentRevisionId: row.current_revision_id,
    anchorKind: row.anchor_kind as DocumentAnchorKind,
    anchor,
    anchorStatus: row.anchor_status,
    conflictDetail: row.conflict_detail,
    editIntent: row.edit_intent,
    status: row.status,
    createdByUserId: row.created_by_user_id,
    resolvedByUserId: row.resolved_by_user_id,
    resolvedAt: row.resolved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messages: messages.map(mapMessageView),
  };
}

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function storeRevisionBlob(
  ownerUserId: string,
  fileId: string,
  filename: string,
  mimeType: string,
  buffer: Buffer
): Promise<string> {
  const platform = getPlatformStorageRuntime();
  const descriptor = await platform.blobStore.put({
    ownerUserId,
    purpose: REVISION_BLOB_PURPOSE,
    contentType: mimeType,
    originalFilename: filename,
    expectedSize: buffer.length,
    metadata: { resourceType: 'document_review', resourceId: fileId },
    source: Readable.from([buffer]),
  });
  return descriptor.id;
}

async function openRevisionBlob(
  revision: StoredDocumentRevision,
  range?: BlobByteRange
) {
  const platform = getPlatformStorageRuntime();
  const ownerUserId = revision.owner_user_id;
  if (revision.blob_id) {
    try {
      return await platform.blobStore.open({
        id: revision.blob_id,
        ownerUserId,
        range,
      });
    } catch (error) {
      if (!(error instanceof BlobNotFoundError)) throw error;
    }
  }

  // The backing document may contain the exact bytes of a missing revision.
  if (revision.source_kind !== 'work') {
    const source = await platform.blobReferences.find(
      'document',
      revision.file_id,
      DOCUMENT_SOURCE_BLOB_PURPOSE
    );
    if (
      source?.ownerUserId === ownerUserId &&
      source.blobId !== revision.blob_id
    ) {
      try {
        const descriptor = await platform.blobStore.stat(
          source.blobId,
          ownerUserId
        );
        if (
          descriptor.sha256 === revision.sha256 &&
          descriptor.size === revision.size_bytes
        )
          return await platform.blobStore.open({
            id: source.blobId,
            ownerUserId,
            range,
          });
      } catch (error) {
        if (!(error instanceof BlobNotFoundError)) throw error;
      }
    }
  }
  throw new DocumentReviewError(
    'Revision binary payload is unavailable.',
    404,
    'REVISION_BLOB_MISSING'
  );
}

async function readRevisionBuffer(
  revision: StoredDocumentRevision
): Promise<Buffer> {
  return streamToBuffer((await openRevisionBlob(revision)).body);
}

function parseWorkCompositeId(
  fileId: string,
  explicitTaskId?: string,
  explicitPath?: string
): { taskId: string; workspacePath: string } | null {
  if (explicitTaskId && explicitPath) {
    return { taskId: explicitTaskId, workspacePath: explicitPath };
  }
  if (!fileId.startsWith(WORK_FILE_ID_PREFIX)) return null;
  const rest = fileId.slice(WORK_FILE_ID_PREFIX.length);
  const sepIdx = rest.indexOf(':');
  if (sepIdx <= 0 || sepIdx >= rest.length - 1) return null;
  const taskId = rest.slice(0, sepIdx);
  const rawEncodedPath = rest.slice(sepIdx + 1);
  try {
    const decoded = Buffer.from(rawEncodedPath, 'base64url').toString('utf8');
    if (decoded && !decoded.includes('\uFFFD')) {
      return { taskId, workspacePath: decoded };
    }
  } catch {
    // Fallback to URL component decoding below
  }
  try {
    return {
      taskId,
      workspacePath: decodeURIComponent(rawEncodedPath),
    };
  } catch {
    return { taskId, workspacePath: rawEncodedPath };
  }
}

export function buildWorkReviewFileId(
  taskId: string,
  workspacePath: string
): string {
  const encoded = Buffer.from(workspacePath, 'utf8').toString('base64url');
  return `${WORK_FILE_ID_PREFIX}${taskId}:${encoded}`;
}

function isLocalHostname(hostname: string): boolean {
  const lower = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return (
    lower === 'localhost' ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === 'host.docker.internal' ||
    lower.endsWith('.local')
  );
}

function assertProviderDataPolicy(
  target: GenerationTarget | null,
  rawProviderSelection: unknown,
  allowRemoteProviderConsent: boolean | undefined
): void {
  const policyEnv = (process.env.DOCUMENT_AI_ALLOW_REMOTE_PROVIDERS || '')
    .trim()
    .toLowerCase();

  let isRemote = false;
  let providerLabel = 'selected AI provider';

  if (target?.activePlugin) {
    providerLabel = target.activePlugin.name || target.activePlugin.id;
    try {
      const parsedUrl = new URL(target.activePlugin.endpoint);
      isRemote = !isLocalHostname(parsedUrl.hostname);
    } catch {
      isRemote = true;
    }
  } else if (target?.providerType === 'ollama') {
    const ollamaUrl = process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434';
    try {
      const parsed = new URL(ollamaUrl);
      isRemote = !isLocalHostname(parsed.hostname);
      providerLabel = `Ollama (${parsed.hostname})`;
    } catch {
      isRemote = false;
    }
  } else if (
    rawProviderSelection &&
    typeof rawProviderSelection === 'object' &&
    'providerType' in rawProviderSelection &&
    rawProviderSelection.providerType === 'plugin'
  ) {
    isRemote = true;
    providerLabel = String(
      (rawProviderSelection as Record<string, unknown>).providerId ||
        'remote plugin'
    );
  }

  if (!isRemote) return;

  if (policyEnv === 'false') {
    throw new DocumentReviewError(
      `Remote AI provider "${providerLabel}" is blocked by document data policy (DOCUMENT_AI_ALLOW_REMOTE_PROVIDERS=false). Select a local provider instead.`,
      403,
      'DOCUMENT_REMOTE_PROVIDER_BLOCKED'
    );
  }

  if (policyEnv !== 'true' && allowRemoteProviderConsent !== true) {
    throw new DocumentReviewError(
      `Sending document excerpts to remote provider "${providerLabel}" requires explicit remote data policy consent.`,
      403,
      'DOCUMENT_REMOTE_PROVIDER_CONSENT_REQUIRED',
      { providerLabel }
    );
  }
}

function buildEditContextSnippet(
  preview: ParsedPreviewSections,
  format: DocumentPreviewFormat,
  anchor: DocumentAnchor
): { selectedContent: string; surroundingContext: string } {
  if (format === 'docx' && preview.docx) {
    const idx = anchor.blockId
      ? preview.docx.blocks.findIndex(b => b.id === anchor.blockId)
      : preview.docx.blocks.findIndex(b =>
          anchor.quote ? b.text.includes(anchor.quote) : false
        );
    const block = idx >= 0 ? preview.docx.blocks[idx] : undefined;
    const before = idx > 0 ? (preview.docx.blocks[idx - 1]?.text ?? '') : '';
    const after =
      idx >= 0 && idx + 1 < preview.docx.blocks.length
        ? (preview.docx.blocks[idx + 1]?.text ?? '')
        : '';
    return {
      selectedContent: anchor.quote || block?.text || '',
      surroundingContext: [before, block?.text ?? '', after]
        .filter(Boolean)
        .join('\n\n'),
    };
  }

  if (format === 'xlsx' && preview.xlsx) {
    const sheet =
      (anchor.sheetName
        ? preview.xlsx.sheets.find(s => s.name === anchor.sheetName)
        : preview.xlsx.sheets[0]) ?? preview.xlsx.sheets[0];
    const refs = anchor.range ? expandCellRange(anchor.range) : [];
    const lines: string[] = [];
    for (const ref of refs.slice(0, 60)) {
      const cell = sheet?.cells[ref];
      lines.push(
        `${ref}: value=${JSON.stringify(cell?.value ?? '')}${
          cell?.formula ? ` formula=${cell.formula}` : ''
        }`
      );
    }
    const nearby = Object.values(sheet?.cells ?? {})
      .slice(0, 40)
      .map(
        c =>
          `${c.ref}=${JSON.stringify(c.value)}${c.formula ? ` (${c.formula})` : ''}`
      )
      .join(', ');
    return {
      selectedContent: lines.join('\n') || anchor.range || '',
      surroundingContext: `Sheet "${sheet?.name ?? 'Sheet1'}": ${nearby}`,
    };
  }

  if (format === 'pptx' && preview.pptx) {
    const slide =
      (anchor.slideIndex
        ? preview.pptx.slides.find(s => s.slideIndex === anchor.slideIndex)
        : preview.pptx.slides[0]) ?? preview.pptx.slides[0];
    const shape = anchor.shapeId
      ? slide?.shapes.find(s => s.shapeId === anchor.shapeId)
      : slide?.shapes.find(s =>
          anchor.quote ? s.text.includes(anchor.quote) : false
        );
    return {
      selectedContent: anchor.quote || shape?.text || '',
      surroundingContext:
        slide?.shapes.map(s => `[${s.name}] ${s.text}`).join('\n') ?? '',
    };
  }

  if (format === 'pdf' && preview.pdf) {
    const pageMeta =
      preview.pdf.pages.find(p => p.pageNumber === (anchor.page ?? 1)) ??
      preview.pdf.pages[0];
    return {
      selectedContent: anchor.quote || pageMeta?.textSnippet || '',
      surroundingContext: `Page ${pageMeta?.pageNumber ?? 1}/${preview.pdf.pageCount} (textLayer=${preview.pdf.hasTextLayer}): ${pageMeta?.textSnippet ?? ''}`,
    };
  }

  if (format === 'image' && preview.image) {
    return {
      selectedContent:
        anchor.label ||
        anchor.w3cSelector?.value ||
        JSON.stringify(anchor.rect ?? anchor.polygon ?? {}),
      surroundingContext: `Image ${preview.image.width ?? '?'}x${preview.image.height ?? '?'} (${preview.image.mimeType})`,
    };
  }

  const textSrc = preview.markdown?.content ?? preview.html?.content ?? '';
  const lines = textSrc.split(/\r?\n/);
  const start = Math.max(1, (anchor.startLine ?? 1) - 3);
  const end = Math.min(
    lines.length,
    (anchor.endLine ?? anchor.startLine ?? 1) + 3
  );
  return {
    selectedContent:
      anchor.quote ||
      lines
        .slice(Math.max(0, (anchor.startLine ?? 1) - 1), anchor.endLine ?? 1)
        .join('\n'),
    surroundingContext: lines.slice(start - 1, end).join('\n'),
  };
}

function extractAiJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1]!.trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
        return parsed && typeof parsed === 'object'
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

class DocumentReviewService {
  /**
   * Resolves a reviewable file target (Document/Knowledge, Work workspace file,
   * or persisted Artifact/Storage item) and computes exact per-user permissions.
   */
  private async resolveTarget(
    fileId: string,
    actor: AuthzActor,
    options: {
      sourceKind?: DocumentReviewSourceKind;
      taskId?: string;
      workPath?: string;
    } = {}
  ): Promise<ResolvedDocumentTarget> {
    const activeLock = mapLockView(await repo().getLock(fileId));

    // 1) Check Work workspace path when explicit or prefixed with `work:`
    const workRef = parseWorkCompositeId(
      fileId,
      options.taskId,
      options.workPath
    );
    if (options.sourceKind === 'work' || workRef) {
      if (!workRef) {
        throw new DocumentReviewError(
          'Invalid Work document identifier.',
          400,
          'INVALID_WORK_FILE_ID'
        );
      }
      const task = await workTaskService
        .requireMutableTaskRecord(workRef.taskId, actor.userId)
        .catch(err => {
          const msg = err instanceof Error ? err.message : 'Task not found';
          throw new DocumentReviewError(msg, 404, 'WORK_TASK_NOT_FOUND');
        });
      const readRes = await workRuntimeService
        .readFile(task, workRef.workspacePath)
        .catch(err => {
          const status =
            err && typeof err === 'object' && 'statusCode' in err
              ? Number(err.statusCode)
              : 404;
          const msg =
            err instanceof Error ? err.message : 'Unable to read Work file';
          throw new DocumentReviewError(
            msg,
            Number.isFinite(status) ? status : 404,
            'WORK_FILE_UNREADABLE'
          );
        });
      const canonicalId = buildWorkReviewFileId(task.id, readRes.path);
      const filename = readRes.path.split('/').pop() || readRes.path;
      const format = resolvePreviewFormat(filename, '');
      const mimeType = defaultMimeForFormat(format, filename);
      const bytes = Buffer.from(readRes.content, 'utf8');
      const latestLock = mapLockView(await repo().getLock(canonicalId));
      const lockBlocked =
        Boolean(latestLock) && latestLock!.lockedByUserId !== actor.userId;

      return {
        fileId: canonicalId,
        sourceKind: 'work',
        ownerUserId: actor.userId,
        filename,
        mimeType,
        format,
        workTaskId: task.id,
        workPath: readRes.path,
        workUpdatedAt: readRes.updatedAt,
        initialBytes: bytes,
        access: {
          canRead: true,
          canWrite: true,
          canResolve: true,
          mode: lockBlocked ? 'view' : 'edit',
          isLocked: Boolean(latestLock),
          lock: latestLock,
          lockBlocked,
          permissionReason: lockBlocked
            ? `Locked by another user${latestLock?.reason ? `: ${latestLock.reason}` : ''}`
            : null,
        },
      };
    }

    // 2) Check persisted Chat/Knowledge/Storage Document + IAM-01 ACLs
    const sharedDoc = await documentService.getDocumentShared(fileId, actor);
    if (sharedDoc) {
      const { document, ownerUserId } = sharedDoc;
      const isOwner = ownerUserId === actor.userId;

      let canWrite = isOwner;
      let canResolve = isOwner;
      let permissionReason: string | null = null;

      if (!isOwner) {
        const directWrite = await authorize(actor, 'write', {
          type: 'document',
          id: document.id,
          ownerUserId,
        });
        const collectionWrite =
          !directWrite.allowed && document.collectionId
            ? await authorize(actor, 'write', {
                type: 'knowledge-collection',
                id: document.collectionId,
                ownerUserId,
              })
            : null;
        canWrite = Boolean(directWrite.allowed || collectionWrite?.allowed);
        canResolve = canWrite;
        if (!canWrite) {
          permissionReason =
            'Read-only shared access: editing and resolving are disabled.';
        }
      }

      const lockBlocked =
        Boolean(activeLock) && activeLock!.lockedByUserId !== actor.userId;
      if (lockBlocked && !permissionReason) {
        permissionReason = `File is locked by another reviewer${activeLock?.reason ? `: ${activeLock.reason}` : ''}.`;
      }

      const format = resolvePreviewFormat(
        document.filename,
        document.fileType || ''
      );
      const mimeType =
        document.fileType && document.fileType.includes('/')
          ? document.fileType
          : defaultMimeForFormat(format, document.filename);

      return {
        fileId: document.id,
        sourceKind:
          options.sourceKind === 'storage' || document.collectionId
            ? 'storage'
            : 'document',
        ownerUserId,
        filename: document.filename,
        mimeType,
        format,
        document,
        access: {
          canRead: true,
          canWrite,
          canResolve,
          mode: canWrite && !lockBlocked ? 'edit' : 'view',
          isLocked: Boolean(activeLock),
          lock: activeLock,
          lockBlocked,
          permissionReason,
        },
      };
    }

    // 3) Check existing registered review revisions (e.g. artifact or standalone review file)
    const latestExisting = await repo().getLatestRevision(fileId);
    if (latestExisting) {
      const isOwner = latestExisting.owner_user_id === actor.userId;
      const canReadDoc = isOwner
        ? true
        : (
            await authorize(actor, 'read', {
              type: 'document',
              id: fileId,
              ownerUserId: latestExisting.owner_user_id,
            })
          ).allowed;
      if (!canReadDoc) {
        throw new DocumentReviewError(
          'Document not found or access denied.',
          404,
          'DOCUMENT_NOT_FOUND'
        );
      }
      const canWrite =
        isOwner ||
        (
          await authorize(actor, 'write', {
            type: 'document',
            id: fileId,
            ownerUserId: latestExisting.owner_user_id,
          })
        ).allowed;
      const lockBlocked =
        Boolean(activeLock) && activeLock!.lockedByUserId !== actor.userId;
      const format = resolvePreviewFormat(
        latestExisting.filename,
        latestExisting.mime_type
      );

      return {
        fileId,
        sourceKind: latestExisting.source_kind,
        ownerUserId: latestExisting.owner_user_id,
        filename: latestExisting.filename,
        mimeType: latestExisting.mime_type,
        format,
        access: {
          canRead: true,
          canWrite,
          canResolve: canWrite,
          mode: canWrite && !lockBlocked ? 'edit' : 'view',
          isLocked: Boolean(activeLock),
          lock: activeLock,
          lockBlocked,
          permissionReason: !canWrite
            ? 'Read-only access: editing and resolving are disabled.'
            : lockBlocked
              ? `File is locked by another reviewer${activeLock?.reason ? `: ${activeLock.reason}` : ''}.`
              : null,
        },
      };
    }

    throw new DocumentReviewError(
      'Document not found or access denied.',
      404,
      'DOCUMENT_NOT_FOUND'
    );
  }

  private assertCanWrite(target: ResolvedDocumentTarget): void {
    if (!target.access.canWrite) {
      throw new DocumentReviewError(
        target.access.permissionReason ||
          'Write permission is required to modify or resolve this document.',
        403,
        'DOCUMENT_READ_ONLY'
      );
    }
    if (target.access.lockBlocked) {
      throw new DocumentReviewError(
        target.access.permissionReason ||
          'Document is currently locked by another user.',
        423,
        'DOCUMENT_LOCKED',
        { lock: target.access.lock }
      );
    }
  }

  private async ensureInitialRevision(
    target: ResolvedDocumentTarget,
    actor: AuthzActor
  ): Promise<StoredDocumentRevision> {
    const existing = await repo().getLatestRevision(target.fileId);
    if (existing) {
      // If Work workspace changed externally on disk since last Work sync, reflect it cleanly
      if (target.sourceKind === 'work' && target.initialBytes) {
        const diskHash = sha256Hex(target.initialBytes);
        if (diskHash !== existing.sha256) {
          const nextBlobId = await storeRevisionBlob(
            target.ownerUserId,
            target.fileId,
            target.filename,
            target.mimeType,
            target.initialBytes
          );
          const nextRev: StoredDocumentRevision = {
            id: randomUUID(),
            file_id: target.fileId,
            source_kind: 'work',
            owner_user_id: target.ownerUserId,
            revision_number: existing.revision_number + 1,
            parent_revision_id: existing.id,
            blob_id: nextBlobId,
            mime_type: target.mimeType,
            filename: target.filename,
            size_bytes: target.initialBytes.length,
            sha256: diskHash,
            created_by_user_id: actor.userId,
            created_by_kind: 'system',
            summary: 'Synced updated workspace file',
            diff_json: null,
            preview_meta_json: null,
            created_at: Date.now(),
          };
          await repo().insertRevision(nextRev);
          return nextRev;
        }
      }
      return existing;
    }

    let initialBuffer: Buffer | undefined = target.initialBytes;
    if (!initialBuffer && target.document) {
      const platform = getPlatformStorageRuntime();
      const sourceRef = await platform.blobReferences.find(
        'document',
        target.document.id,
        DOCUMENT_SOURCE_BLOB_PURPOSE
      );
      if (sourceRef && sourceRef.ownerUserId === target.ownerUserId) {
        const opened = await platform.blobStore.open({
          id: sourceRef.blobId,
          ownerUserId: target.ownerUserId,
        });
        initialBuffer = await streamToBuffer(opened.body);
      } else if (typeof target.document.content === 'string') {
        initialBuffer = Buffer.from(target.document.content, 'utf8');
      }
    }

    if (!initialBuffer) {
      throw new DocumentReviewError(
        'Original source bytes for this document are unavailable.',
        404,
        'DOCUMENT_SOURCE_MISSING'
      );
    }

    const blobId = await storeRevisionBlob(
      target.ownerUserId,
      target.fileId,
      target.filename,
      target.mimeType,
      initialBuffer
    );
    const rev1: StoredDocumentRevision = {
      id: randomUUID(),
      file_id: target.fileId,
      source_kind: target.sourceKind,
      owner_user_id: target.ownerUserId,
      revision_number: 1,
      parent_revision_id: null,
      blob_id: blobId,
      mime_type: target.mimeType,
      filename: target.filename,
      size_bytes: initialBuffer.length,
      sha256: sha256Hex(initialBuffer),
      created_by_user_id: target.ownerUserId,
      created_by_kind: 'system',
      summary: 'Initial revision',
      diff_json: null,
      preview_meta_json: null,
      created_at: target.document?.createdAt ?? Date.now(),
    };
    await repo().insertRevision(rev1);
    return rev1;
  }

  private async syncTargetBackingDocument(
    target: ResolvedDocumentTarget,
    updatedBuffer: Buffer,
    updatedMimeType: string
  ): Promise<void> {
    if (target.sourceKind === 'work' && target.workTaskId && target.workPath) {
      const task = await workTaskService.requireMutableTaskRecord(
        target.workTaskId,
        target.ownerUserId
      );
      await workRuntimeService.writeFile(
        task,
        target.workPath,
        updatedBuffer.toString('utf8')
      );
      return;
    }

    if (target.document) {
      const platform = getPlatformStorageRuntime();
      const updatedBlob = await platform.blobStore.put({
        ownerUserId: target.ownerUserId,
        purpose: DOCUMENT_SOURCE_BLOB_PURPOSE,
        contentType: updatedMimeType,
        originalFilename: target.document.filename,
        expectedSize: updatedBuffer.length,
        metadata: { resourceType: 'document', resourceId: target.document.id },
        source: Readable.from([updatedBuffer]),
      });
      await platform.blobReferences.attach({
        blobId: updatedBlob.id,
        ownerUserId: target.ownerUserId,
        resourceType: 'document',
        resourceId: target.document.id,
        purpose: DOCUMENT_SOURCE_BLOB_PURPOSE,
        createdAt: Date.now(),
      });

      let extractedContent = target.document.content;
      try {
        if (
          target.document.fileType === 'docx' ||
          target.document.fileType === 'xlsx' ||
          target.document.fileType === 'pptx' ||
          target.document.fileType === 'txt' ||
          target.document.fileType === 'md' ||
          target.document.fileType === 'csv'
        ) {
          const extracted = await extractDocumentContentByType(
            updatedBuffer,
            target.document.fileType
          );
          extractedContent = extracted.content;
        }
      } catch {
        // Non-fatal: keep prior extracted text if re-extraction does not support format
      }

      await storageService.saveDocument(
        {
          ...target.document,
          content: extractedContent,
          size: updatedBuffer.length,
          metadata: {
            ...(target.document.metadata ?? {}),
            lastReviewEditAt: Date.now(),
          },
        },
        target.ownerUserId
      );
    }
  }

  async openDocumentPreview(
    fileId: string,
    actor: AuthzActor,
    options: {
      revisionId?: string;
      sourceKind?: DocumentReviewSourceKind;
      taskId?: string;
      workPath?: string;
    } = {}
  ): Promise<DocumentPreviewPayload> {
    const target = await this.resolveTarget(fileId, actor, options);
    const latest = await this.ensureInitialRevision(target, actor);
    const selected = options.revisionId
      ? await repo().getRevisionById(options.revisionId)
      : latest;

    if (!selected || selected.file_id !== target.fileId) {
      throw new DocumentReviewError(
        'Requested document revision does not exist.',
        404,
        'REVISION_NOT_FOUND'
      );
    }

    const revisions = await repo().listRevisions(target.fileId);
    const format = resolvePreviewFormat(selected.filename, selected.mime_type);
    const buffer = await readRevisionBuffer(selected);

    let sections: ParsedPreviewSections = {};
    let conversionError: string | null = null;

    try {
      sections = await parseDocumentPreview(buffer, format, selected.mime_type);
    } catch (error) {
      if (error instanceof DocumentConversionError) {
        conversionError = error.message;
      } else {
        conversionError =
          error instanceof Error ? error.message : 'Preview conversion failed.';
      }
    }

    await recordAuditEvent({
      actorUserId: actor.userId,
      action: 'document_review.preview',
      targetType: 'document',
      targetId: target.fileId,
      result: conversionError ? 'failure' : 'success',
      details: {
        revisionId: selected.id,
        revisionNumber: selected.revision_number,
        format,
        ...(conversionError ? { conversionError } : {}),
      },
    });

    return {
      fileId: target.fileId,
      sourceKind: target.sourceKind,
      filename: selected.filename,
      mimeType: selected.mime_type,
      format,
      revision: mapRevisionView(selected),
      revisions: revisions.map(mapRevisionView),
      access: target.access,
      conversionError,
      ...sections,
    };
  }

  async listRevisions(
    fileId: string,
    actor: AuthzActor
  ): Promise<DocumentRevisionView[]> {
    const target = await this.resolveTarget(fileId, actor);
    await this.ensureInitialRevision(target, actor);
    const rows = await repo().listRevisions(target.fileId);
    return rows.map(mapRevisionView);
  }

  async getRevisionRawBytes(
    fileId: string,
    revisionId: string,
    actor: AuthzActor,
    range?: BlobByteRange
  ): Promise<{
    revision: DocumentRevisionView;
    stream: Readable;
    size: number;
    contentType: string;
    filename: string;
    contentRange: {
      start: number;
      end: number;
      total: number;
      length: number;
    } | null;
  }> {
    const target = await this.resolveTarget(fileId, actor);
    const rev = await repo().getRevisionById(revisionId);
    if (!rev || rev.file_id !== target.fileId) {
      throw new DocumentReviewError(
        'Requested document revision not found.',
        404,
        'REVISION_NOT_FOUND'
      );
    }
    const opened = await openRevisionBlob(rev, range);

    return {
      revision: mapRevisionView(rev),
      stream: opened.body,
      size: opened.range?.total ?? opened.descriptor.size,
      contentType: rev.mime_type,
      filename: rev.filename,
      contentRange: opened.range,
    };
  }

  /**
   * Registers an uploaded or artifact file as a new (or initial) revision.
   * For `artifact` sources with `contentBase64` / `content`, initializes Revision #1.
   */
  async createManualOrArtifactRevision(
    fileId: string,
    actor: AuthzActor,
    input: {
      sourceKind?: DocumentReviewSourceKind;
      filename?: string;
      mimeType?: string;
      content?: string;
      contentBase64?: string;
      summary?: string;
    }
  ): Promise<{
    preview: DocumentPreviewPayload;
    revision: DocumentRevisionView;
  }> {
    const canonicalId = fileId.trim();
    const isNewArtifact =
      canonicalId.startsWith(ARTIFACT_FILE_ID_PREFIX) ||
      input.sourceKind === 'artifact' ||
      input.sourceKind === 'storage';

    let existingTarget: ResolvedDocumentTarget | null = null;
    try {
      existingTarget = await this.resolveTarget(canonicalId, actor, {
        sourceKind: input.sourceKind,
      });
    } catch (err) {
      if (
        !(err instanceof DocumentReviewError) ||
        err.statusCode !== 404 ||
        !isNewArtifact
      ) {
        throw err;
      }
    }

    if (existingTarget) {
      this.assertCanWrite(existingTarget);
    }

    const buffer =
      typeof input.contentBase64 === 'string' && input.contentBase64.length > 0
        ? Buffer.from(input.contentBase64, 'base64')
        : typeof input.content === 'string'
          ? Buffer.from(input.content, 'utf8')
          : null;

    if (!buffer) {
      throw new DocumentReviewError(
        'Either content or contentBase64 must be provided.',
        400,
        'MISSING_REVISION_CONTENT'
      );
    }

    const filename =
      input.filename?.trim() || existingTarget?.filename || 'document.txt';
    const format = resolvePreviewFormat(filename, input.mimeType || '');
    const mimeType =
      input.mimeType?.trim() || defaultMimeForFormat(format, filename);

    if (!existingTarget) {
      const blobId = await storeRevisionBlob(
        actor.userId,
        canonicalId,
        filename,
        mimeType,
        buffer
      );
      const rev1: StoredDocumentRevision = {
        id: randomUUID(),
        file_id: canonicalId,
        source_kind: input.sourceKind || 'artifact',
        owner_user_id: actor.userId,
        revision_number: 1,
        parent_revision_id: null,
        blob_id: blobId,
        mime_type: mimeType,
        filename,
        size_bytes: buffer.length,
        sha256: sha256Hex(buffer),
        created_by_user_id: actor.userId,
        created_by_kind: 'user',
        summary: input.summary || 'Created artifact revision #1',
        diff_json: null,
        preview_meta_json: null,
        created_at: Date.now(),
      };
      await repo().insertRevision(rev1);
      const preview = await this.openDocumentPreview(canonicalId, actor, {
        revisionId: rev1.id,
      });
      return { preview, revision: mapRevisionView(rev1) };
    }

    const latest = await this.ensureInitialRevision(existingTarget, actor);
    const nextBlobId = await storeRevisionBlob(
      existingTarget.ownerUserId,
      existingTarget.fileId,
      filename,
      mimeType,
      buffer
    );
    const nextRev: StoredDocumentRevision = {
      id: randomUUID(),
      file_id: existingTarget.fileId,
      source_kind: existingTarget.sourceKind,
      owner_user_id: existingTarget.ownerUserId,
      revision_number: latest.revision_number + 1,
      parent_revision_id: latest.id,
      blob_id: nextBlobId,
      mime_type: mimeType,
      filename,
      size_bytes: buffer.length,
      sha256: sha256Hex(buffer),
      created_by_user_id: actor.userId,
      created_by_kind: 'user',
      summary:
        input.summary || `Uploaded revision #${latest.revision_number + 1}`,
      diff_json: null,
      preview_meta_json: null,
      created_at: Date.now(),
    };
    await repo().insertRevision(nextRev);
    await this.syncTargetBackingDocument(existingTarget, buffer, mimeType);
    const preview = await this.openDocumentPreview(
      existingTarget.fileId,
      actor,
      {
        revisionId: nextRev.id,
      }
    );
    return { preview, revision: mapRevisionView(nextRev) };
  }

  async saveManualOfficeEdit(
    fileId: string,
    actor: AuthzActor,
    raw: unknown
  ): Promise<{
    preview: DocumentPreviewPayload;
    revision: DocumentRevisionView;
  }> {
    const input = (raw ?? {}) as Record<string, unknown>;
    const {
      baseRevisionId,
      kind,
      value,
      blockId,
      sheetName,
      cell,
      axis,
      action,
    } = input;
    if (
      typeof baseRevisionId !== 'string' ||
      !baseRevisionId ||
      typeof value !== 'string' ||
      value.length > 16_000 ||
      /[^\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/u.test(
        value.replace(/\n/g, '')
      ) ||
      (kind !== 'docx_paragraph' &&
        kind !== 'docx_append' &&
        kind !== 'docx_autosave' &&
        kind !== 'xlsx_cell' &&
        kind !== 'xlsx_autosave' &&
        kind !== 'xlsx_structure')
    )
      throw new DocumentReviewError(
        'Invalid document edit.',
        400,
        'INVALID_DOCUMENT_EDIT'
      );

    const target = await this.resolveTarget(fileId, actor);
    this.assertCanWrite(target);
    if (target.sourceKind === 'work')
      throw new DocumentReviewError(
        'Manual Office editing is available for saved documents.',
        422,
        'UNSUPPORTED_DOCUMENT_EDIT'
      );

    const conflict = () =>
      new DocumentReviewError(
        'The document has changed. Open the latest version before editing.',
        409,
        'DOCUMENT_CONFLICT'
      );
    const lease = await getCoordinator().acquireLease(
      `document-review:manual:${target.fileId}`,
      120_000
    );
    if (!lease) throw conflict();
    try {
      const latest = await repo().getLatestRevision(target.fileId);
      if (latest?.id !== baseRevisionId) throw conflict();
      const format = resolvePreviewFormat(latest.filename, latest.mime_type);
      const buffer = await readRevisionBuffer(latest);
      let applied: AppliedDocumentEditResult;
      try {
        if (format === 'docx' && kind === 'docx_autosave') {
          const changes = input.paragraphs;
          if (!changes || typeof changes !== 'object' || Array.isArray(changes))
            throw new DocumentConversionError(
              'Expected changed Word paragraphs.'
            );
          const paragraphs = Object.entries(changes as Record<string, unknown>);
          if (
            !paragraphs.length ||
            paragraphs.length > 100 ||
            paragraphs.some(
              ([id, text]) =>
                !/^p-\d+$/.test(id) ||
                typeof text !== 'string' ||
                text.length > 16_000 ||
                /[^\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/u.test(
                  text.replace(/\n/g, '')
                )
            )
          ) {
            throw new DocumentConversionError(
              'Invalid Word paragraph changes.'
            );
          }
          applied = applyManualDocxAutosave(
            buffer,
            paragraphs as [string, string][]
          );
        } else if (
          format === 'docx' &&
          kind === 'docx_paragraph' &&
          typeof blockId === 'string' &&
          /^p-\d+$/.test(blockId)
        ) {
          if (
            value.includes('\n') &&
            (
              await repo().listThreads(target.fileId, {
                includeResolved: false,
              })
            ).length
          )
            throw new DocumentConversionError(
              'Resolve open comments before splitting a Word paragraph.'
            );
          applied = applyManualDocxEdit(buffer, value, blockId);
        } else if (
          format === 'docx' &&
          kind === 'docx_append' &&
          value.trim()
        ) {
          applied = applyManualDocxEdit(buffer, value);
        } else if (
          format === 'xlsx' &&
          kind === 'xlsx_structure' &&
          typeof sheetName === 'string' &&
          sheetName.length <= 31 &&
          typeof cell === 'string' &&
          /^[A-Z]{1,3}[1-9][0-9]{0,6}$/.test(cell) &&
          (axis === 'row' || axis === 'column' || axis === 'cell') &&
          (action === 'insert' || action === 'delete')
        ) {
          const threads = await repo().listThreads(target.fileId, {
            includeResolved: false,
          });
          if (
            threads.some(
              thread =>
                parseJsonSafe<DocumentAnchor>(thread.anchor_json)?.sheetName ===
                sheetName
            )
          )
            throw new DocumentConversionError(
              'Resolve open comments on this worksheet before moving cells.'
            );
          applied = applyXlsxStructureEdit(
            buffer,
            sheetName,
            cell,
            axis,
            action
          );
        } else if (
          format === 'xlsx' &&
          (kind === 'xlsx_cell' || kind === 'xlsx_autosave')
        ) {
          const cells = kind === 'xlsx_autosave' ? input.cells : [input];
          if (!Array.isArray(cells) || !cells.length || cells.length > 100)
            throw new DocumentConversionError('Invalid Excel cell changes.');
          const sheets = new Map<
            string,
            Record<string, { value: string; literalText: boolean }>
          >();
          for (const change of cells) {
            const { sheetName, cell, value } = (change ?? {}) as Record<
              string,
              unknown
            >;
            const parsed =
              typeof cell === 'string' &&
              /^[A-Z]{1,3}[1-9][0-9]{0,6}$/.test(cell)
                ? parseCellRef(cell)
                : null;
            if (
              typeof sheetName !== 'string' ||
              !sheetName ||
              sheetName.length > 31 ||
              typeof cell !== 'string' ||
              !parsed ||
              parsed.col > 16_384 ||
              parsed.row > 1_048_576 ||
              typeof value !== 'string' ||
              value.length > 16_000 ||
              /[^\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/u.test(
                value
              )
            )
              throw new DocumentConversionError('Invalid Excel cell.');
            const updates = sheets.get(sheetName) ?? {};
            updates[cell] = {
              value,
              literalText:
                String(Number(value)) !== value ||
                value.replace(/\D/g, '').length > 15,
            };
            sheets.set(sheetName, updates);
          }
          applied = applyXlsxSheetEdits(
            buffer,
            sheets,
            kind === 'xlsx_cell' ? 'Edited Excel cell' : 'Edited Excel cells'
          );
        } else {
          throw new DocumentConversionError(
            'The edit does not match a supported paragraph or cell.'
          );
        }
      } catch (error) {
        if (error instanceof DocumentConversionError)
          throw new DocumentReviewError(
            error.message,
            422,
            'INVALID_DOCUMENT_EDIT'
          );
        throw error;
      }
      this.assertCanWrite(await this.resolveTarget(target.fileId, actor));
      if (
        (await repo().getLatestRevision(target.fileId))?.id !== baseRevisionId
      )
        throw conflict();
      const revisionId = randomUUID();
      const blobId = await storeRevisionBlob(
        target.ownerUserId,
        target.fileId,
        latest.filename,
        applied.updatedMimeType,
        applied.updatedBuffer
      );
      const next: StoredDocumentRevision = {
        ...latest,
        id: revisionId,
        revision_number: latest.revision_number + 1,
        parent_revision_id: latest.id,
        blob_id: blobId,
        size_bytes: applied.updatedBuffer.length,
        sha256: sha256Hex(applied.updatedBuffer),
        mime_type: applied.updatedMimeType,
        created_by_user_id: actor.userId,
        created_by_kind: 'user',
        created_at: Date.now(),
        summary: applied.diff.summary,
        diff_json: JSON.stringify({
          ...applied.diff,
          beforeRevisionId: latest.id,
          afterRevisionId: revisionId,
        }),
        preview_meta_json: null,
      };
      try {
        await repo().insertRevision(next);
      } catch (error) {
        if (!(await repo().getRevisionById(next.id))) {
          await getPlatformStorageRuntime()
            .blobStore.delete({ id: blobId, ownerUserId: target.ownerUserId })
            .catch(() => undefined);
          if (
            (await repo().getLatestRevision(target.fileId))?.id !==
            baseRevisionId
          )
            throw conflict();
          throw error;
        }
      }
      await this.syncTargetBackingDocument(
        target,
        applied.updatedBuffer,
        applied.updatedMimeType
      );
      await recordAuditEvent({
        actorUserId: actor.userId,
        action: 'document_review.manual_edit',
        targetType: 'document',
        targetId: target.fileId,
        result: 'success',
        details: { baseRevisionId, revisionId },
      });
      const preview = await this.openDocumentPreview(target.fileId, actor, {
        revisionId,
      });
      return { preview, revision: mapRevisionView(next) };
    } finally {
      await lease.release().catch(() => undefined);
    }
  }

  async restoreRevision(
    fileId: string,
    revisionId: string,
    actor: AuthzActor
  ): Promise<DocumentPreviewPayload> {
    const target = await this.resolveTarget(fileId, actor);
    this.assertCanWrite(target);

    const targetRev = await repo().getRevisionById(revisionId);
    if (!targetRev || targetRev.file_id !== target.fileId) {
      throw new DocumentReviewError(
        'Target revision not found for this document.',
        404,
        'REVISION_NOT_FOUND'
      );
    }

    const latest = await this.ensureInitialRevision(target, actor);
    const restoredBuffer = await readRevisionBuffer(targetRev);
    const newBlobId = await storeRevisionBlob(
      target.ownerUserId,
      target.fileId,
      targetRev.filename,
      targetRev.mime_type,
      restoredBuffer
    );

    const restoredRev: StoredDocumentRevision = {
      id: randomUUID(),
      file_id: target.fileId,
      source_kind: target.sourceKind,
      owner_user_id: target.ownerUserId,
      revision_number: latest.revision_number + 1,
      parent_revision_id: latest.id,
      blob_id: newBlobId,
      mime_type: targetRev.mime_type,
      filename: targetRev.filename,
      size_bytes: restoredBuffer.length,
      sha256: targetRev.sha256,
      created_by_user_id: actor.userId,
      created_by_kind: 'restore',
      summary: `Restored from revision #${targetRev.revision_number}`,
      diff_json: null,
      preview_meta_json: null,
      created_at: Date.now(),
    };
    await repo().insertRevision(restoredRev);
    await this.syncTargetBackingDocument(
      target,
      restoredBuffer,
      targetRev.mime_type
    );

    // Re-evaluate open threads so their anchors track the restored document accurately
    const openThreads = await repo().listThreads(target.fileId, {
      includeResolved: false,
    });
    if (openThreads.length > 0) {
      const restoredFormat = resolvePreviewFormat(
        restoredRev.filename,
        restoredRev.mime_type
      );
      const latestBuffer = await readRevisionBuffer(latest);
      const [basePreview, restoredPreview] = await Promise.all([
        parseDocumentPreview(
          latestBuffer,
          target.format,
          latest.mime_type
        ).catch(() => ({}) as ParsedPreviewSections),
        parseDocumentPreview(
          restoredBuffer,
          restoredFormat,
          restoredRev.mime_type
        ).catch(() => ({}) as ParsedPreviewSections),
      ]);

      for (const th of openThreads) {
        const parsedAnchor = parseJsonSafe<DocumentAnchor>(th.anchor_json);
        if (!parsedAnchor) continue;
        const evalResult = tryReanchor(
          parsedAnchor,
          restoredFormat,
          basePreview,
          restoredPreview
        );
        await repo().updateThread(th.id, {
          current_revision_id: restoredRev.id,
          anchor_json: JSON.stringify(evalResult.anchor),
          anchor_status: evalResult.status,
          conflict_detail:
            evalResult.status === 'conflict'
              ? (evalResult.reason ?? null)
              : null,
          updated_at: Date.now(),
        });
      }
    }

    await recordAuditEvent({
      actorUserId: actor.userId,
      action: 'document_review.restore_revision',
      targetType: 'document',
      targetId: target.fileId,
      result: 'success',
      details: {
        restoredFromRevisionId: targetRev.id,
        restoredFromRevisionNumber: targetRev.revision_number,
        newRevisionId: restoredRev.id,
        newRevisionNumber: restoredRev.revision_number,
      },
    });

    return this.openDocumentPreview(target.fileId, actor, {
      revisionId: restoredRev.id,
    });
  }

  async acquireLock(
    fileId: string,
    actor: AuthzActor,
    reason?: string,
    ttlMs?: number
  ): Promise<DocumentLockView> {
    const target = await this.resolveTarget(fileId, actor);
    if (!target.access.canWrite) {
      throw new DocumentReviewError(
        'Write permission is required to lock this document.',
        403,
        'DOCUMENT_READ_ONLY'
      );
    }
    const existing = mapLockView(await repo().getLock(target.fileId));
    if (existing && existing.lockedByUserId !== actor.userId) {
      throw new DocumentReviewError(
        'Document is already locked by another user.',
        423,
        'DOCUMENT_LOCKED',
        { lock: existing }
      );
    }

    const now = Date.now();
    const lockRecord: StoredDocumentLock = {
      file_id: target.fileId,
      owner_user_id: target.ownerUserId,
      locked_by_user_id: actor.userId,
      reason: reason?.trim() || 'Locked for active editing',
      locked_at: now,
      expires_at:
        typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0
          ? now + Math.min(ttlMs, 24 * 60 * 60 * 1000)
          : null,
    };
    await repo().upsertLock(lockRecord);

    await recordAuditEvent({
      actorUserId: actor.userId,
      action: 'document_review.lock',
      targetType: 'document',
      targetId: target.fileId,
      result: 'success',
    });

    return mapLockView(lockRecord)!;
  }

  async releaseLock(fileId: string, actor: AuthzActor): Promise<boolean> {
    const target = await this.resolveTarget(fileId, actor);
    if (!target.access.canWrite) {
      throw new DocumentReviewError(
        'Write permission is required to unlock this document.',
        403,
        'DOCUMENT_READ_ONLY'
      );
    }
    const existing = mapLockView(await repo().getLock(target.fileId));
    if (
      existing &&
      existing.lockedByUserId !== actor.userId &&
      target.ownerUserId !== actor.userId
    ) {
      throw new DocumentReviewError(
        'Only the lock holder or document owner can release this lock.',
        403,
        'DOCUMENT_LOCK_FORBIDDEN'
      );
    }
    return repo().releaseLock(target.fileId);
  }

  async listThreads(
    fileId: string,
    actor: AuthzActor,
    options: { includeResolved?: boolean } = {}
  ): Promise<DocumentCommentThreadView[]> {
    const target = await this.resolveTarget(fileId, actor);
    const includeResolved = options.includeResolved === true;
    const [threads, allMessages] = await Promise.all([
      repo().listThreads(target.fileId, { includeResolved }),
      repo().listMessagesForFile(target.fileId, includeResolved),
    ]);

    const byThread = new Map<string, StoredDocumentCommentMessage[]>();
    for (const msg of allMessages) {
      const list = byThread.get(msg.thread_id) ?? [];
      list.push(msg);
      byThread.set(msg.thread_id, list);
    }

    return threads.map(th => mapThreadView(th, byThread.get(th.id) ?? []));
  }

  private async getHydratedThread(
    threadId: string
  ): Promise<DocumentCommentThreadView> {
    const row = await repo().getThreadById(threadId);
    if (!row) {
      throw new DocumentReviewError(
        'Comment thread not found.',
        404,
        'THREAD_NOT_FOUND'
      );
    }
    const messages = await repo().listMessages(threadId);
    return mapThreadView(row, messages);
  }

  async createThread(
    fileId: string,
    actor: AuthzActor,
    input: CreateDocumentCommentInput & {
      allowRemoteProviderConsent?: boolean;
    }
  ): Promise<DocumentCommentActionResult> {
    const target = await this.resolveTarget(fileId, actor, {
      sourceKind: input.sourceKind,
    });
    const latest = await this.ensureInitialRevision(target, actor);
    const trimmedBody = input.body?.trim();
    if (!trimmedBody) {
      throw new DocumentReviewError(
        'Comment body cannot be empty.',
        400,
        'EMPTY_COMMENT_BODY'
      );
    }
    if (!input.anchor || !input.anchor.kind) {
      throw new DocumentReviewError(
        'Comment anchor is required.',
        400,
        'MISSING_ANCHOR'
      );
    }

    const explicitTrigger =
      Boolean(input.triggerAi) || /(^|\s)@ai\b/i.test(trimmedBody);
    const editIntent: DocumentEditIntent =
      input.editIntent === 'edit_content' ? 'edit_content' : 'annotate';

    if (explicitTrigger || editIntent === 'edit_content') {
      this.assertCanWrite(target);
    }

    const triggerAi =
      explicitTrigger ||
      (Boolean(input.autoAi) &&
        target.access.canWrite &&
        !target.access.lockBlocked);

    const resolvedAiTarget = triggerAi
      ? await this.resolveAndValidateAiTarget(
          actor,
          input.model,
          input.providerSelection,
          input.allowRemoteProviderConsent
        )
      : undefined;

    const baseRev =
      (input.revisionId
        ? await repo().getRevisionById(input.revisionId)
        : latest) ?? latest;
    if (baseRev.file_id !== target.fileId) {
      throw new DocumentReviewError(
        'Anchor revision does not belong to this document.',
        400,
        'INVALID_REVISION'
      );
    }

    const now = Date.now();
    const threadId = randomUUID();
    const messageId = randomUUID();
    const threadRow: StoredDocumentCommentThread = {
      id: threadId,
      file_id: target.fileId,
      owner_user_id: target.ownerUserId,
      revision_id: baseRev.id,
      current_revision_id: latest.id,
      anchor_kind: input.anchor.kind,
      anchor_json: JSON.stringify(input.anchor),
      anchor_status: 'attached',
      conflict_detail: null,
      edit_intent: editIntent,
      status: triggerAi ? 'ai_processing' : 'open',
      created_by_user_id: actor.userId,
      resolved_by_user_id: null,
      resolved_at: null,
      created_at: now,
      updated_at: now,
    };
    await repo().insertThread(threadRow);

    await repo().insertMessage({
      id: messageId,
      thread_id: threadId,
      author_user_id: actor.userId,
      author_kind: 'user',
      body: trimmedBody,
      mentions_ai: triggerAi ? 1 : 0,
      target_revision_id: null,
      diff_json: null,
      created_at: now,
    });

    if (!triggerAi) {
      return {
        thread: await this.getHydratedThread(threadId),
        createdRevision: null,
      };
    }

    return this.executeAiTurnOnThread(target, threadId, baseRev, trimmedBody, {
      actor,
      messageId,
      editIntent,
      model: input.model,
      providerSelection: input.providerSelection,
      allowRemoteProviderConsent: input.allowRemoteProviderConsent,
      resolvedAiTarget,
    });
  }

  async replyToThread(
    threadId: string,
    actor: AuthzActor,
    input: ReplyDocumentCommentInput & {
      allowRemoteProviderConsent?: boolean;
    }
  ): Promise<DocumentCommentActionResult> {
    if (!CONFIRMS_WORD.test(input.body?.trim() ?? '')) {
      return this.postThreadReply(threadId, actor, input);
    }
    // Hold confirmations across replicas so two clicks cannot create two copies.
    const lease = await getCoordinator().acquireLease(
      `document-review:confirmation:${threadId}`,
      30_000
    );
    if (!lease) {
      throw new DocumentReviewError(
        'A confirmation is already being processed.',
        409,
        'DOCUMENT_CONFLICT'
      );
    }
    const heartbeat = setInterval(() => {
      void lease.extend(30_000).catch(() => undefined);
    }, 10_000);
    heartbeat.unref();
    try {
      return await this.postThreadReply(threadId, actor, input);
    } finally {
      clearInterval(heartbeat);
      await lease.release().catch(() => undefined);
    }
  }

  private async postThreadReply(
    threadId: string,
    actor: AuthzActor,
    input: ReplyDocumentCommentInput & {
      allowRemoteProviderConsent?: boolean;
    }
  ): Promise<DocumentCommentActionResult> {
    const existingRow = await repo().getThreadById(threadId);
    if (!existingRow) {
      throw new DocumentReviewError(
        'Comment thread not found.',
        404,
        'THREAD_NOT_FOUND'
      );
    }

    const target = await this.resolveTarget(existingRow.file_id, actor);
    if (existingRow.status === 'resolved') {
      throw new DocumentReviewError(
        'Thread is already resolved. Reopen it before posting follow-up edits.',
        400,
        'THREAD_ALREADY_RESOLVED'
      );
    }

    const trimmedBody = input.body?.trim();
    if (!trimmedBody) {
      throw new DocumentReviewError(
        'Reply body cannot be empty.',
        400,
        'EMPTY_COMMENT_BODY'
      );
    }

    const explicitTrigger =
      Boolean(input.triggerAi) || /(^|\s)@ai\b/i.test(trimmedBody);
    const editIntent: DocumentEditIntent =
      input.editIntent === 'edit_content' || input.editIntent === 'annotate'
        ? input.editIntent
        : existingRow.edit_intent;

    if (explicitTrigger) {
      this.assertCanWrite(target);
    }

    const triggerAi =
      explicitTrigger ||
      (Boolean(input.autoAi) &&
        target.access.canWrite &&
        !target.access.lockBlocked);

    if (triggerAi) {
      if (existingRow.anchor_status === 'conflict') {
        const latest = await this.ensureInitialRevision(target, actor);
        throw new DocumentReviewError(
          existingRow.conflict_detail ||
            'Thread anchor is in conflict with newer revisions. Re-select the region before running AI edits.',
          409,
          'DOCUMENT_ANCHOR_CONFLICT',
          {
            thread: await this.getHydratedThread(threadId),
            conflict: true,
            latestRevisionId: latest.id,
          }
        );
      }
    }

    const resolvedAiTarget = triggerAi
      ? await this.resolveAndValidateAiTarget(
          actor,
          input.model,
          input.providerSelection,
          input.allowRemoteProviderConsent
        )
      : undefined;

    const now = Date.now();
    const messageId = randomUUID();
    await repo().insertMessage({
      id: messageId,
      thread_id: threadId,
      author_user_id: actor.userId,
      author_kind: 'user',
      body: trimmedBody,
      mentions_ai: triggerAi ? 1 : 0,
      target_revision_id: null,
      diff_json: null,
      created_at: now,
    });

    if (!triggerAi) {
      await repo().updateThread(threadId, {
        status:
          existingRow.status === 'pending_review' ? 'open' : existingRow.status,
        updated_at: now,
      });
      return {
        thread: await this.getHydratedThread(threadId),
        createdRevision: null,
      };
    }

    await repo().updateThread(threadId, {
      status: 'ai_processing',
      edit_intent: editIntent,
      updated_at: now,
    });

    const baseRev =
      (input.baseRevisionId
        ? await repo().getRevisionById(input.baseRevisionId)
        : await repo().getRevisionById(existingRow.current_revision_id)) ??
      (await this.ensureInitialRevision(target, actor));

    return this.executeAiTurnOnThread(target, threadId, baseRev, trimmedBody, {
      actor,
      messageId,
      editIntent,
      model: input.model,
      providerSelection: input.providerSelection,
      allowRemoteProviderConsent: input.allowRemoteProviderConsent,
      resolvedAiTarget,
    });
  }

  private async resolveAndValidateAiTarget(
    actor: AuthzActor,
    model?: string,
    providerSelection?: unknown,
    allowRemoteProviderConsent?: boolean
  ): Promise<{
    requestedModel: string;
    normalizedProvider: ChatProviderSelection | undefined;
    preparedTarget: GenerationTarget | null;
  }> {
    const normalizedProvider =
      providerSelection && typeof providerSelection === 'object'
        ? (providerSelection as ChatProviderSelection)
        : undefined;
    const requestedModel = model?.trim() || 'default';

    let preparedTarget: GenerationTarget | null = null;
    if (!testAiEditResponder || normalizedProvider?.providerType === 'plugin') {
      try {
        preparedTarget = await chatGenerationService.prepareGenerationTarget(
          requestedModel,
          actor.userId,
          {},
          normalizedProvider
        );
      } catch (err) {
        if (!testAiEditResponder) {
          throw new DocumentReviewError(
            err instanceof Error
              ? err.message
              : 'Unable to resolve AI model for document edit.',
            400,
            'AI_MODEL_RESOLUTION_FAILED'
          );
        }
      }
    }

    assertProviderDataPolicy(
      preparedTarget,
      normalizedProvider,
      allowRemoteProviderConsent
    );

    return {
      requestedModel,
      normalizedProvider,
      preparedTarget,
    };
  }

  private async executeAiTurnOnThread(
    target: ResolvedDocumentTarget,
    threadId: string,
    baseRev: StoredDocumentRevision,
    instruction: string,
    options: {
      actor: AuthzActor;
      messageId: string;
      editIntent: DocumentEditIntent;
      model?: string;
      providerSelection?: unknown;
      allowRemoteProviderConsent?: boolean;
      resolvedAiTarget?: {
        requestedModel: string;
        normalizedProvider: ChatProviderSelection | undefined;
        preparedTarget: GenerationTarget | null;
      };
    }
  ): Promise<DocumentCommentActionResult> {
    const currentRow = await repo().getThreadById(threadId);
    if (!currentRow) {
      throw new DocumentReviewError(
        'Thread disappeared.',
        404,
        'THREAD_NOT_FOUND'
      );
    }
    let anchor = parseJsonSafe<DocumentAnchor>(currentRow.anchor_json) ?? {
      kind: currentRow.anchor_kind as DocumentAnchorKind,
    };

    const baseBuffer = await readRevisionBuffer(baseRev);
    const baseFormat = resolvePreviewFormat(
      baseRev.filename,
      baseRev.mime_type
    );
    const basePreview = await parseDocumentPreview(
      baseBuffer,
      baseFormat,
      baseRev.mime_type
    ).catch(error => {
      throw new DocumentReviewError(
        error instanceof Error ? error.message : 'Unable to parse document.',
        422,
        'DOCUMENT_CONVERSION_FAILED'
      );
    });

    const effectiveIntent = options.editIntent;

    // Step A: Re-anchor upfront if another revision already landed before AI ran
    const preLatest = await this.ensureInitialRevision(target, options.actor);
    if (preLatest.id !== baseRev.id) {
      const preLatestBuffer = await readRevisionBuffer(preLatest);
      const preLatestPreview = await parseDocumentPreview(
        preLatestBuffer,
        resolvePreviewFormat(preLatest.filename, preLatest.mime_type),
        preLatest.mime_type
      ).catch(() => ({}) as ParsedPreviewSections);

      const preCheck = tryReanchor(
        anchor,
        baseFormat,
        basePreview,
        preLatestPreview
      );
      if (preCheck.status === 'conflict') {
        const detail =
          preCheck.reason ||
          'Document changed before AI edit could begin. Re-select the region.';
        await this.markThreadConflict(threadId, preLatest.id, detail);
        throw new DocumentReviewError(detail, 409, 'DOCUMENT_CONFLICT', {
          thread: await this.getHydratedThread(threadId),
          conflict: true,
          latestRevisionId: preLatest.id,
        });
      }
      anchor = preCheck.anchor;
    }

    // Step B: Resolve generation target and enforce provider remote data policy BEFORE egress
    const { requestedModel, normalizedProvider, preparedTarget } =
      options.resolvedAiTarget ??
      (await this.resolveAndValidateAiTarget(
        options.actor,
        options.model,
        options.providerSelection,
        options.allowRemoteProviderConsent
      ));

    const historyRows = await repo().listMessages(threadId);
    const currentIndex = historyRows.findIndex(
      message => message.id === options.messageId
    );
    const priorMessages = historyRows.slice(0, Math.max(0, currentIndex));
    const newestFirst = [...priorMessages].reverse();
    const offerIndex = newestFirst.findIndex(
      message => message.author_kind === 'ai' && message.body === PDF_WORD_OFFER
    );
    const pendingOffer = newestFirst[offerIndex];
    const originalRequest = newestFirst
      .slice(offerIndex + 1)
      .find(message => message.author_kind === 'user');
    const wordRequest =
      baseFormat === 'pdf' &&
      effectiveIntent === 'edit_content' &&
      CONFIRMS_WORD.test(instruction) &&
      pendingOffer?.target_revision_id === baseRev.id &&
      originalRequest?.author_user_id === options.actor.userId &&
      newestFirst
        .slice(0, offerIndex)
        .every(message =>
          message.author_kind === 'user'
            ? CONFIRMS_WORD.test(message.body)
            : !parseJsonSafe<DocumentEditDiffView>(message.diff_json)
                ?.generatedDocument
        )
        ? originalRequest.body
        : null;
    const snippet = buildEditContextSnippet(basePreview, baseFormat, anchor);

    // Step C: Invoke AI responder (or test hook) without modifying files yet
    let aiOutput: AiEditResponderOutput;
    let wordPages: string[] | undefined;
    try {
      if (wordRequest) {
        wordPages = await extractPdfPagesForWord(baseBuffer);
        const selectedPage = wordPages[(anchor.page ?? 1) - 1];
        if (!selectedPage || selectedPage.length > 16_000) {
          throw new DocumentConversionError(
            'Select a readable PDF page with up to 16,000 characters.'
          );
        }
        snippet.selectedContent = selectedPage;
      }
      if (testAiEditResponder) {
        aiOutput = await testAiEditResponder({
          fileId: target.fileId,
          filename: baseRev.filename,
          format: baseFormat,
          mimeType: baseRev.mime_type,
          revisionId: baseRev.id,
          anchor,
          instruction: wordRequest ?? instruction,
          editIntent: effectiveIntent,
          selectedContent: snippet.selectedContent,
          surroundingContext: snippet.surroundingContext,
          history: historyRows.map(mapMessageView),
          model: requestedModel,
          providerSelection: normalizedProvider,
        });
      } else {
        aiOutput = await this.invokeLlmForDocumentEdit(
          preparedTarget!,
          options.actor.userId,
          {
            filename: baseRev.filename,
            format: baseFormat,
            anchor,
            instruction: wordRequest ?? instruction,
            wordConversion: Boolean(wordRequest),
            editIntent: effectiveIntent,
            selectedContent: snippet.selectedContent,
            surroundingContext: snippet.surroundingContext,
            history: priorMessages
              .filter(message => message.author_kind !== 'system')
              .slice(-12)
              .map(message => ({
                authorKind: message.author_kind,
                body: message.body.slice(0, 1200),
              })),
          }
        );
      }
    } catch (error) {
      await repo().updateThread(threadId, {
        status: 'open',
        updated_at: Date.now(),
      });
      throw error instanceof DocumentReviewError
        ? error
        : new DocumentReviewError(
            error instanceof Error
              ? error.message
              : 'AI edit generation failed.',
            502,
            'AI_GENERATION_FAILED'
          );
    }

    // Step D: Check for concurrent edits that occurred WHILE AI was generating!
    const latestAfterAi = await this.ensureInitialRevision(
      target,
      options.actor
    );
    let applyTargetRev = latestAfterAi;
    let applyBuffer = await readRevisionBuffer(applyTargetRev);
    let anchorStatus: 'attached' | 'reanchored' = 'attached';

    if (latestAfterAi.id !== baseRev.id) {
      const latestPreview = await parseDocumentPreview(
        applyBuffer,
        resolvePreviewFormat(applyTargetRev.filename, applyTargetRev.mime_type),
        applyTargetRev.mime_type
      ).catch(() => ({}) as ParsedPreviewSections);

      const recheck = tryReanchor(
        anchor,
        baseFormat,
        basePreview,
        latestPreview
      );
      if (recheck.status === 'conflict') {
        const detail =
          recheck.reason ||
          'Another collaborator updated the anchored region while AI was processing. Latest revision preserved; please re-select your region.';
        await this.markThreadConflict(threadId, latestAfterAi.id, detail);
        await recordAuditEvent({
          actorUserId: options.actor.userId,
          action: 'document_review.ai_edit_conflict',
          targetType: 'document',
          targetId: target.fileId,
          result: 'failure',
          details: {
            threadId,
            baseRevisionId: baseRev.id,
            latestRevisionId: latestAfterAi.id,
          },
        });
        throw new DocumentReviewError(detail, 409, 'DOCUMENT_CONFLICT', {
          thread: await this.getHydratedThread(threadId),
          conflict: true,
          latestRevisionId: latestAfterAi.id,
        });
      }
      anchor = recheck.anchor;
      anchorStatus =
        recheck.status === 'reanchored' ? 'reanchored' : 'attached';
    }

    let generatedDocument: DocumentEditDiffView['generatedDocument'];
    if (wordPages) {
      try {
        if (applyTargetRev.id !== baseRev.id) {
          throw new DocumentReviewError(
            'The PDF changed. Request the edit again on the latest revision.',
            409,
            'DOCUMENT_CONFLICT'
          );
        }
        const replacement = aiOutput.replacementText?.trim();
        if (aiOutput.action === 'reply' || !replacement) {
          throw new DocumentConversionError(
            'The AI did not return an edited page. The PDF was preserved.'
          );
        }
        this.assertCanWrite(
          await this.resolveTarget(target.fileId, options.actor)
        );
        wordPages[(anchor.page ?? 1) - 1] = replacement;
        const generated = await generateDocumentBuffer({
          filename: baseRev.filename.replace(/\.pdf$/i, '') + '-edited.docx',
          format: 'docx',
          content: wordPages.join('\n\n'),
        });
        const saved = await documentService.processDocument(
          generated.filename,
          generated.buffer,
          generated.mimeType,
          options.actor.userId
        );
        generatedDocument = { id: saved.id, filename: saved.filename };
      } catch (error) {
        await repo().updateThread(threadId, {
          status: 'open',
          updated_at: Date.now(),
        });
        throw error instanceof DocumentReviewError
          ? error
          : new DocumentReviewError(
              error instanceof Error
                ? error.message
                : 'Word conversion failed.',
              422,
              'DOCUMENT_EDIT_APPLY_FAILED'
            );
      }
    }

    const offerWord =
      baseFormat === 'pdf' &&
      effectiveIntent === 'edit_content' &&
      aiOutput.action !== 'reply' &&
      !generatedDocument;
    if (aiOutput.action === 'reply' || offerWord || generatedDocument) {
      const doneAt = Date.now();
      await repo().updateThread(threadId, {
        current_revision_id: applyTargetRev.id,
        anchor_json: JSON.stringify(anchor),
        anchor_status: anchorStatus,
        conflict_detail: null,
        status: 'open',
        updated_at: doneAt,
      });

      await repo().insertMessage({
        id: randomUUID(),
        thread_id: threadId,
        author_user_id: null,
        author_kind: 'ai',
        body: offerWord ? PDF_WORD_OFFER : aiOutput.explanation,
        mentions_ai: 0,
        target_revision_id: applyTargetRev.id,
        diff_json: generatedDocument
          ? JSON.stringify({
              kind: 'conversion',
              summary: generatedDocument.filename,
              editIntent: 'edit_content',
              generatedDocument,
            } satisfies DocumentEditDiffView)
          : null,
        created_at: doneAt,
      });

      return {
        thread: await this.getHydratedThread(threadId),
        createdRevision: null,
      };
    }

    // Step E: Apply surgical edit or annotation on `applyTargetRev`
    const summaryText =
      aiOutput.summary?.trim() ||
      aiOutput.explanation.trim().slice(0, 140) ||
      'Applied AI review edit';

    let applied: AppliedDocumentEditResult;
    try {
      applied = await this.applyFormatEdit(
        applyBuffer,
        baseFormat,
        applyTargetRev.mime_type,
        anchor,
        effectiveIntent,
        aiOutput,
        summaryText
      );
    } catch (error) {
      const detail =
        error instanceof Error
          ? error.message
          : 'Failed to apply AI edit onto latest document revision.';
      if (latestAfterAi.id !== baseRev.id) {
        await this.markThreadConflict(threadId, latestAfterAi.id, detail);
        throw new DocumentReviewError(detail, 409, 'DOCUMENT_CONFLICT', {
          thread: await this.getHydratedThread(threadId),
          conflict: true,
          latestRevisionId: latestAfterAi.id,
        });
      }
      await repo().updateThread(threadId, {
        status: 'open',
        updated_at: Date.now(),
      });
      throw new DocumentReviewError(detail, 422, 'DOCUMENT_EDIT_APPLY_FAILED');
    }

    const doneAt = Date.now();
    const newBlobId = await storeRevisionBlob(
      target.ownerUserId,
      target.fileId,
      applyTargetRev.filename,
      applied.updatedMimeType,
      applied.updatedBuffer
    );

    const newRevisionId = randomUUID();
    const diffWithRevs: DocumentEditDiffView = {
      ...applied.diff,
      beforeRevisionId: applyTargetRev.id,
      afterRevisionId: newRevisionId,
    };

    const newRevision: StoredDocumentRevision = {
      id: newRevisionId,
      file_id: target.fileId,
      source_kind: target.sourceKind,
      owner_user_id: target.ownerUserId,
      revision_number: applyTargetRev.revision_number + 1,
      parent_revision_id: applyTargetRev.id,
      blob_id: newBlobId,
      mime_type: applied.updatedMimeType,
      filename: applyTargetRev.filename,
      size_bytes: applied.updatedBuffer.length,
      sha256: sha256Hex(applied.updatedBuffer),
      created_by_user_id: options.actor.userId,
      created_by_kind: 'ai',
      summary: summaryText,
      diff_json: JSON.stringify(diffWithRevs),
      preview_meta_json: null,
      created_at: doneAt,
    };
    await repo().insertRevision(newRevision);

    if (effectiveIntent === 'edit_content') {
      await this.syncTargetBackingDocument(
        target,
        applied.updatedBuffer,
        applied.updatedMimeType
      );
    }

    // Update anchor quote/snapshot to track the new revision so follow-up replies attach cleanly
    const updatedAnchor = this.advanceAnchorAfterEdit(
      anchor,
      baseFormat,
      applied
    );

    await repo().updateThread(threadId, {
      current_revision_id: newRevision.id,
      anchor_json: JSON.stringify(updatedAnchor),
      anchor_status: anchorStatus,
      conflict_detail: null,
      status: 'pending_review',
      updated_at: doneAt,
    });

    await repo().insertMessage({
      id: randomUUID(),
      thread_id: threadId,
      author_user_id: null,
      author_kind: 'ai',
      body: aiOutput.explanation,
      mentions_ai: 0,
      target_revision_id: newRevision.id,
      diff_json: JSON.stringify(diffWithRevs),
      created_at: doneAt,
    });

    await recordAuditEvent({
      actorUserId: options.actor.userId,
      action: 'document_review.ai_edit',
      targetType: 'document',
      targetId: target.fileId,
      result: 'success',
      details: {
        threadId,
        baseRevisionId: applyTargetRev.id,
        newRevisionId: newRevision.id,
        editIntent: effectiveIntent,
        format: baseFormat,
      },
    });

    return {
      thread: await this.getHydratedThread(threadId),
      createdRevision: mapRevisionView(newRevision),
    };
  }

  private async markThreadConflict(
    threadId: string,
    latestRevisionId: string,
    reason: string
  ): Promise<void> {
    const now = Date.now();
    await repo().updateThread(threadId, {
      status: 'open',
      anchor_status: 'conflict',
      conflict_detail: reason,
      current_revision_id: latestRevisionId,
      updated_at: now,
    });
    await repo().insertMessage({
      id: randomUUID(),
      thread_id: threadId,
      author_user_id: null,
      author_kind: 'system',
      body: `Edit conflict: ${reason}`,
      mentions_ai: 0,
      target_revision_id: latestRevisionId,
      diff_json: null,
      created_at: now,
    });
  }

  private advanceAnchorAfterEdit(
    anchor: DocumentAnchor,
    format: DocumentPreviewFormat,
    applied: AppliedDocumentEditResult
  ): DocumentAnchor {
    if (
      (format === 'docx' ||
        format === 'pptx' ||
        format === 'markdown' ||
        format === 'html' ||
        format === 'text' ||
        format === 'pdf') &&
      applied.diff.afterText !== undefined
    ) {
      return {
        ...anchor,
        quote: applied.diff.afterText,
      };
    }
    if (format === 'xlsx' && applied.diff.cellChanges?.length) {
      const nextSnapshot = { ...(anchor.cellSnapshot ?? {}) };
      for (const change of applied.diff.cellChanges) {
        nextSnapshot[change.ref] = {
          value: change.afterValue,
          formula: change.afterFormula ?? null,
        };
      }
      return {
        ...anchor,
        cellSnapshot: nextSnapshot,
      };
    }
    return anchor;
  }

  private async applyFormatEdit(
    buffer: Buffer,
    format: DocumentPreviewFormat,
    mimeType: string,
    anchor: DocumentAnchor,
    editIntent: DocumentEditIntent,
    aiOutput: AiEditResponderOutput,
    summary: string
  ): Promise<AppliedDocumentEditResult> {
    if (editIntent === 'annotate' && format !== 'image') {
      return {
        updatedBuffer: buffer,
        updatedMimeType: mimeType,
        diff: {
          kind: 'annotation',
          summary,
          editIntent: 'annotate',
          beforeText:
            anchor.quote || anchor.range || anchor.label || 'Selection',
          afterText: aiOutput.replacementText ?? aiOutput.explanation,
        },
      };
    }

    switch (format) {
      case 'docx':
        return applyDocxEdit(
          buffer,
          anchor,
          aiOutput.replacementText ?? aiOutput.explanation,
          summary
        );
      case 'xlsx': {
        const updates =
          aiOutput.cellUpdates && Object.keys(aiOutput.cellUpdates).length > 0
            ? aiOutput.cellUpdates
            : anchor.range
              ? Object.fromEntries(
                  expandCellRange(anchor.range).map(ref => [
                    ref,
                    { value: aiOutput.replacementText ?? aiOutput.explanation },
                  ])
                )
              : {};
        if (Object.keys(updates).length === 0) {
          throw new DocumentConversionError(
            'AI response did not specify any XLSX cell updates.'
          );
        }
        return applyXlsxRangeEdit(buffer, anchor, updates, summary);
      }
      case 'pptx':
        return applyPptxEdit(
          buffer,
          anchor,
          aiOutput.replacementText ?? aiOutput.explanation,
          summary
        );
      case 'markdown':
      case 'html':
      case 'text':
        return applyMarkdownOrHtmlEdit(
          buffer,
          anchor,
          aiOutput.replacementText ?? aiOutput.explanation,
          format,
          mimeType,
          summary
        );
      case 'pdf':
        throw new Error('PDF content edits require a Word conversion first.');
      case 'image':
        return applyImageEdit(buffer, mimeType, anchor, aiOutput.explanation, {
          editIntent,
          summary,
          editedBytes: aiOutput.editedBytes,
          editedMimeType: aiOutput.editedMimeType,
        });
    }
  }

  private async invokeLlmForDocumentEdit(
    target: GenerationTarget,
    userId: string,
    ctx: {
      filename: string;
      format: DocumentPreviewFormat;
      anchor: DocumentAnchor;
      instruction: string;
      editIntent: DocumentEditIntent;
      selectedContent: string;
      surroundingContext: string;
      history: Pick<DocumentCommentMessageView, 'authorKind' | 'body'>[];
      wordConversion: boolean;
    }
  ): Promise<AiEditResponderOutput> {
    const schemaHint =
      ctx.format === 'xlsx'
        ? '{"action": "edit" | "reply", "summary": "short change title", "explanation": "clear note in user language", "cellUpdates": {"B2": {"value": 123, "formula": "=SUM(B1:B1)"}}}'
        : ctx.format === 'image'
          ? '{"action": "edit" | "reply", "summary": "short annotation/edit title", "explanation": "detailed description of region change or annotation"}'
          : '{"action": "edit" | "reply", "summary": "short change title", "explanation": "brief reply or explanation of changes", "replacementText": "exact replacement text for the selected region (when action is edit)"}';

    const promptText = [
      `You are reviewing a comment on a ${ctx.format.toUpperCase()} document named "${ctx.filename}" (intent: "${ctx.editIntent}").`,
      `Anchor: ${JSON.stringify(ctx.anchor)}`,
      `Selected content:\n"""\n${ctx.selectedContent}\n"""`,
      `Surrounding context:\n"""\n${ctx.surroundingContext}\n"""`,
      ...(ctx.history.length
        ? [
            `Earlier messages in this review thread (oldest first): ${JSON.stringify(ctx.history)}`,
          ]
        : []),
      `Reviewer comment: ${ctx.instruction}`,
      ...(ctx.wordConversion
        ? [
            'Conversion is confirmed. Selected content is the full source page. Use the anchor to locate the originally selected portion, apply the requested change only there, and return action "edit" with replacementText containing the complete edited page as Markdown. Preserve facts and all unaffected content on this page. Never claim a file was created yourself.',
          ]
        : ctx.format === 'pdf' && ctx.editIntent === 'edit_content'
          ? [
              'For PDF content changes, classify the request as "edit" so Libre WebUI can ask whether to use Word. Never claim the PDF was modified. For a question about the PDF, classify it as "reply" and answer normally.',
            ]
          : []),
      `Decide whether the comment asks to change/edit/fix/rewrite/recalculate the document ("action": "edit") OR is only a question/discussion note needing a reply without modifying the file ("action": "reply"). Respond ONLY with valid JSON matching: ${schemaHint}`,
    ].join('\n\n');

    const ollamaMessages: OllamaChatMessage[] = [
      {
        role: 'system',
        content:
          'You read anchored document comments, decide whether the document needs an edit ("edit") or just a helpful reply ("reply"), and respond strictly as JSON. Use the earlier messages of this thread to interpret references and short answers in the latest reviewer comment.',
      },
      { role: 'user', content: promptText },
    ];
    const pluginMessages: ChatMessage[] = ollamaMessages.map((m, idx) => ({
      id: `doc-edit-${idx}`,
      role: m.role,
      content: m.content,
      timestamp: Date.now(),
    }));

    const result = await chatGenerationService.executeNonStreaming({
      target,
      ollamaMessages,
      pluginMessages,
      userId,
      pluginFallbackPolicy: 'disabled',
    });

    const parsed = extractAiJsonObject(result.assistantContent);
    if (!parsed) {
      return {
        action: 'reply',
        explanation: result.assistantContent.trim(),
      };
    }

    const action = parsed.action === 'reply' ? 'reply' : 'edit';
    return {
      action,
      explanation:
        typeof parsed.explanation === 'string' && parsed.explanation.trim()
          ? parsed.explanation.trim()
          : action === 'reply'
            ? 'Reviewed selection.'
            : 'Applied requested edit.',
      summary:
        typeof parsed.summary === 'string' ? parsed.summary.trim() : undefined,
      replacementText:
        typeof parsed.replacementText === 'string'
          ? parsed.replacementText
          : undefined,
      cellUpdates:
        parsed.cellUpdates && typeof parsed.cellUpdates === 'object'
          ? (parsed.cellUpdates as Record<string, XlsxCellUpdateSpec>)
          : undefined,
    };
  }

  async resolveThread(
    threadId: string,
    actor: AuthzActor
  ): Promise<DocumentCommentThreadView> {
    const existing = await repo().getThreadById(threadId);
    if (!existing) {
      throw new DocumentReviewError(
        'Comment thread not found.',
        404,
        'THREAD_NOT_FOUND'
      );
    }
    const target = await this.resolveTarget(existing.file_id, actor);
    if (!target.access.canResolve) {
      throw new DocumentReviewError(
        'Resolve permission is required to mark this thread resolved.',
        403,
        'THREAD_RESOLVE_FORBIDDEN'
      );
    }
    if (existing.status === 'ai_processing') {
      throw new DocumentReviewError(
        'Cannot resolve thread while AI processing is active.',
        409,
        'THREAD_PROCESSING'
      );
    }

    const now = Date.now();
    await repo().updateThread(threadId, {
      status: 'resolved',
      resolved_by_user_id: actor.userId,
      resolved_at: now,
      updated_at: now,
    });

    await recordAuditEvent({
      actorUserId: actor.userId,
      action: 'document_review.resolve_thread',
      targetType: 'document',
      targetId: existing.file_id,
      result: 'success',
      details: { threadId },
    });

    return this.getHydratedThread(threadId);
  }

  async reopenThread(
    threadId: string,
    actor: AuthzActor
  ): Promise<DocumentCommentThreadView> {
    const existing = await repo().getThreadById(threadId);
    if (!existing) {
      throw new DocumentReviewError(
        'Comment thread not found.',
        404,
        'THREAD_NOT_FOUND'
      );
    }
    const target = await this.resolveTarget(existing.file_id, actor);
    if (!target.access.canResolve) {
      throw new DocumentReviewError(
        'Permission required to reopen this resolved thread.',
        403,
        'THREAD_REOPEN_FORBIDDEN'
      );
    }

    const now = Date.now();
    await repo().updateThread(threadId, {
      status: 'open',
      resolved_by_user_id: null,
      resolved_at: null,
      updated_at: now,
    });

    await recordAuditEvent({
      actorUserId: actor.userId,
      action: 'document_review.reopen_thread',
      targetType: 'document',
      targetId: existing.file_id,
      result: 'success',
      details: { threadId },
    });

    return this.getHydratedThread(threadId);
  }

  async reanchorThread(
    threadId: string,
    actor: AuthzActor,
    input: { revisionId?: string; anchor: DocumentAnchor }
  ): Promise<DocumentCommentThreadView> {
    const existing = await repo().getThreadById(threadId);
    if (!existing) {
      throw new DocumentReviewError(
        'Comment thread not found.',
        404,
        'THREAD_NOT_FOUND'
      );
    }
    const target = await this.resolveTarget(existing.file_id, actor);
    this.assertCanWrite(target);

    if (!input.anchor || !input.anchor.kind) {
      throw new DocumentReviewError(
        'Updated anchor is required to re-attach the thread.',
        400,
        'MISSING_ANCHOR'
      );
    }

    const latest = await this.ensureInitialRevision(target, actor);
    const rev =
      (input.revisionId
        ? await repo().getRevisionById(input.revisionId)
        : latest) ?? latest;
    if (rev.file_id !== target.fileId) {
      throw new DocumentReviewError(
        'Target revision does not match document.',
        400,
        'INVALID_REVISION'
      );
    }

    const now = Date.now();
    await repo().updateThread(threadId, {
      revision_id: rev.id,
      current_revision_id: rev.id,
      anchor_kind: input.anchor.kind,
      anchor_json: JSON.stringify(input.anchor),
      anchor_status: 'attached',
      conflict_detail: null,
      status: 'open',
      updated_at: now,
    });

    await repo().insertMessage({
      id: randomUUID(),
      thread_id: threadId,
      author_user_id: actor.userId,
      author_kind: 'system',
      body: `Re-attached thread anchor onto revision #${rev.revision_number}.`,
      mentions_ai: 0,
      target_revision_id: rev.id,
      diff_json: null,
      created_at: now,
    });

    return this.getHydratedThread(threadId);
  }
}

const documentReviewService = new DocumentReviewService();
export default documentReviewService;
