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

import express from 'express';
import { authenticate, type AuthenticatedRequest } from '../middleware/auth.js';
import type { BlobByteRange } from '../platform/storage/blobStore.js';
import documentReviewService, {
  DocumentReviewError,
} from '../services/documentReviewService.js';
import type { ApiResponse } from '../types/index.js';
import type {
  DocumentAnchor,
  DocumentEditIntent,
  DocumentReviewSourceKind,
} from '../types/documentReview.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('routes:document-review');

const router = express.Router();
router.use(authenticate);

function requireUserId(req: express.Request): string {
  const userId = (req as AuthenticatedRequest).user?.userId;
  if (!userId) {
    throw new DocumentReviewError(
      'Authenticated user context missing.',
      401,
      'AUTH_REQUIRED'
    );
  }
  return userId;
}

function getActor(req: express.Request) {
  const authReq = req as AuthenticatedRequest;
  return {
    userId: requireUserId(req),
    role: authReq.user?.role,
  };
}

function parseSourceKind(raw: unknown): DocumentReviewSourceKind | undefined {
  if (
    raw === 'document' ||
    raw === 'work' ||
    raw === 'artifact' ||
    raw === 'storage'
  ) {
    return raw;
  }
  return undefined;
}

function sanitizeDownloadFilename(name: string): string {
  const cleaned = name.replace(/["\\\r\n]/g, '_').trim();
  return cleaned || 'document';
}

function parseRangeHeader(
  headerValue: string | undefined
): BlobByteRange | 'invalid' | undefined {
  if (!headerValue) return undefined;
  const match = headerValue.match(/^bytes=(\d+)-(\d*)$/);
  if (!match) return 'invalid';
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : undefined;
  if (
    !Number.isSafeInteger(start) ||
    start < 0 ||
    (end !== undefined && (!Number.isSafeInteger(end) || end < start))
  ) {
    return 'invalid';
  }
  return { start, ...(end !== undefined ? { end } : {}) };
}

function sendRouteError(res: express.Response, error: unknown): void {
  if (error instanceof DocumentReviewError) {
    res.status(error.statusCode).json({
      success: false,
      error: error.message,
      code: error.code,
      ...(error.details ? { data: error.details } : {}),
    } as ApiResponse);
    return;
  }
  logger.error('Document review route error:', error);
  res.status(500).json({
    success: false,
    error: error instanceof Error ? error.message : 'Internal server error',
  } as ApiResponse);
}

router.get('/files/:fileId/preview', async (req, res) => {
  try {
    const actor = getActor(req);
    const revisionId =
      typeof req.query.revisionId === 'string' && req.query.revisionId.trim()
        ? req.query.revisionId.trim()
        : undefined;
    const taskId =
      typeof req.query.taskId === 'string' && req.query.taskId.trim()
        ? req.query.taskId.trim()
        : undefined;
    const workPath =
      typeof req.query.workPath === 'string' && req.query.workPath.trim()
        ? req.query.workPath.trim()
        : undefined;
    const payload = await documentReviewService.openDocumentPreview(
      req.params.fileId as string,
      actor,
      {
        revisionId,
        sourceKind: parseSourceKind(req.query.sourceKind),
        taskId,
        workPath,
      }
    );
    res.json({ success: true, data: payload } as ApiResponse);
  } catch (error) {
    sendRouteError(res, error);
  }
});

router.get('/files/:fileId/revisions', async (req, res) => {
  try {
    const actor = getActor(req);
    const revisions = await documentReviewService.listRevisions(
      req.params.fileId as string,
      actor
    );
    res.json({ success: true, data: revisions } as ApiResponse);
  } catch (error) {
    sendRouteError(res, error);
  }
});

router.post('/files/:fileId/revisions', async (req, res) => {
  try {
    const actor = getActor(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.officeEdit !== undefined) {
      const result = await documentReviewService.saveManualOfficeEdit(
        req.params.fileId as string,
        actor,
        body.officeEdit
      );
      res.status(201).json({ success: true, data: result } as ApiResponse);
      return;
    }
    const result = await documentReviewService.createManualOrArtifactRevision(
      req.params.fileId as string,
      actor,
      {
        sourceKind: parseSourceKind(body.sourceKind),
        filename: typeof body.filename === 'string' ? body.filename : undefined,
        mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
        content: typeof body.content === 'string' ? body.content : undefined,
        contentBase64:
          typeof body.contentBase64 === 'string'
            ? body.contentBase64
            : undefined,
        summary: typeof body.summary === 'string' ? body.summary : undefined,
      }
    );
    res.status(201).json({ success: true, data: result } as ApiResponse);
  } catch (error) {
    sendRouteError(res, error);
  }
});

router.get('/files/:fileId/revisions/:revisionId/raw', async (req, res) => {
  try {
    const actor = getActor(req);
    const parsedRange = parseRangeHeader(req.headers.range);
    if (parsedRange === 'invalid') {
      res.status(416).set('Accept-Ranges', 'bytes').end();
      return;
    }

    const raw = await documentReviewService.getRevisionRawBytes(
      req.params.fileId as string,
      req.params.revisionId as string,
      actor,
      parsedRange
    );

    const download =
      req.query.download === '1' || req.query.download === 'true';
    const safeFilename = sanitizeDownloadFilename(raw.filename);
    const disposition = download ? 'attachment' : 'inline';

    res.status(raw.contentRange ? 206 : 200);
    res.set({
      'Content-Type': raw.contentType,
      'Content-Length': String(raw.contentRange?.length ?? raw.size),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `${disposition}; filename="${safeFilename}"; filename*=UTF-8''${encodeURIComponent(raw.filename)}`,
    });
    if (raw.contentRange) {
      res.set(
        'Content-Range',
        `bytes ${raw.contentRange.start}-${raw.contentRange.end}/${raw.contentRange.total}`
      );
    }

    raw.stream.on('error', err => {
      logger.warn('Document revision stream failed', err);
      res.destroy(err instanceof Error ? err : undefined);
    });
    raw.stream.pipe(res);
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'invalid-range'
    ) {
      res.status(416).set('Accept-Ranges', 'bytes').end();
      return;
    }
    sendRouteError(res, error);
  }
});

router.post(
  '/files/:fileId/revisions/:revisionId/restore',
  async (req, res) => {
    try {
      const actor = getActor(req);
      const payload = await documentReviewService.restoreRevision(
        req.params.fileId as string,
        req.params.revisionId as string,
        actor
      );
      res.json({ success: true, data: payload } as ApiResponse);
    } catch (error) {
      sendRouteError(res, error);
    }
  }
);

router.put('/files/:fileId/lock', async (req, res) => {
  try {
    const actor = getActor(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const lock = await documentReviewService.acquireLock(
      req.params.fileId as string,
      actor,
      typeof body.reason === 'string' ? body.reason : undefined,
      typeof body.ttlMs === 'number' ? body.ttlMs : undefined
    );
    res.json({ success: true, data: lock } as ApiResponse);
  } catch (error) {
    sendRouteError(res, error);
  }
});

router.delete('/files/:fileId/lock', async (req, res) => {
  try {
    const actor = getActor(req);
    const released = await documentReviewService.releaseLock(
      req.params.fileId as string,
      actor
    );
    res.json({ success: true, data: { released } } as ApiResponse);
  } catch (error) {
    sendRouteError(res, error);
  }
});

router.get('/files/:fileId/threads', async (req, res) => {
  try {
    const actor = getActor(req);
    const includeResolved = req.query.includeResolved === 'true';
    const threads = await documentReviewService.listThreads(
      req.params.fileId as string,
      actor,
      { includeResolved }
    );
    res.json({ success: true, data: threads } as ApiResponse);
  } catch (error) {
    sendRouteError(res, error);
  }
});

router.post('/files/:fileId/threads', async (req, res) => {
  try {
    const actor = getActor(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const editIntent: DocumentEditIntent =
      body.editIntent === 'edit_content' ? 'edit_content' : 'annotate';
    const result = await documentReviewService.createThread(
      req.params.fileId as string,
      actor,
      {
        revisionId: typeof body.revisionId === 'string' ? body.revisionId : '',
        anchor: body.anchor as DocumentAnchor,
        body: typeof body.body === 'string' ? body.body : '',
        editIntent,
        triggerAi:
          typeof body.triggerAi === 'boolean' ? body.triggerAi : undefined,
        autoAi: typeof body.autoAi === 'boolean' ? body.autoAi : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
        providerSelection: body.providerSelection,
        sourceKind: parseSourceKind(body.sourceKind),
        allowRemoteProviderConsent:
          typeof body.allowRemoteProviderConsent === 'boolean'
            ? body.allowRemoteProviderConsent
            : undefined,
      }
    );
    res.status(201).json({ success: true, data: result } as ApiResponse);
  } catch (error) {
    sendRouteError(res, error);
  }
});

router.post('/threads/:threadId/replies', async (req, res) => {
  try {
    const actor = getActor(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const editIntent =
      body.editIntent === 'edit_content' || body.editIntent === 'annotate'
        ? body.editIntent
        : undefined;
    const result = await documentReviewService.replyToThread(
      req.params.threadId as string,
      actor,
      {
        body: typeof body.body === 'string' ? body.body : '',
        editIntent,
        triggerAi:
          typeof body.triggerAi === 'boolean' ? body.triggerAi : undefined,
        autoAi: typeof body.autoAi === 'boolean' ? body.autoAi : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
        providerSelection: body.providerSelection,
        baseRevisionId:
          typeof body.baseRevisionId === 'string'
            ? body.baseRevisionId
            : undefined,
        allowRemoteProviderConsent:
          typeof body.allowRemoteProviderConsent === 'boolean'
            ? body.allowRemoteProviderConsent
            : undefined,
      }
    );
    res.json({ success: true, data: result } as ApiResponse);
  } catch (error) {
    sendRouteError(res, error);
  }
});

router.post('/threads/:threadId/resolve', async (req, res) => {
  try {
    const actor = getActor(req);
    const thread = await documentReviewService.resolveThread(
      req.params.threadId as string,
      actor
    );
    res.json({ success: true, data: thread } as ApiResponse);
  } catch (error) {
    sendRouteError(res, error);
  }
});

router.post('/threads/:threadId/reopen', async (req, res) => {
  try {
    const actor = getActor(req);
    const thread = await documentReviewService.reopenThread(
      req.params.threadId as string,
      actor
    );
    res.json({ success: true, data: thread } as ApiResponse);
  } catch (error) {
    sendRouteError(res, error);
  }
});

router.patch('/threads/:threadId/reanchor', async (req, res) => {
  try {
    const actor = getActor(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const thread = await documentReviewService.reanchorThread(
      req.params.threadId as string,
      actor,
      {
        revisionId:
          typeof body.revisionId === 'string' ? body.revisionId : undefined,
        anchor: body.anchor as DocumentAnchor,
      }
    );
    res.json({ success: true, data: thread } as ApiResponse);
  } catch (error) {
    sendRouteError(res, error);
  }
});

export default router;
