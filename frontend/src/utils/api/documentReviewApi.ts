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

import type { ApiResponse } from '@/types';
import type {
  CreateDocumentCommentInput,
  DocumentAnchor,
  DocumentCommentActionResult,
  DocumentCommentThreadView,
  DocumentLockView,
  DocumentPreviewPayload,
  DocumentReviewSourceKind,
  DocumentRevisionView,
  ManualOfficeEdit,
  ReplyDocumentCommentInput,
} from '@/types/documentReview';
import { API_BASE_URL } from '@/utils/config';
import { api } from './client';

export interface OpenDocumentPreviewParams {
  revisionId?: string;
  sourceKind?: DocumentReviewSourceKind;
  taskId?: string;
  workPath?: string;
}

export const documentReviewApi = {
  openPreview: (
    fileId: string,
    params: OpenDocumentPreviewParams = {}
  ): Promise<ApiResponse<DocumentPreviewPayload>> => {
    const query = new URLSearchParams();
    if (params.revisionId) query.set('revisionId', params.revisionId);
    if (params.sourceKind) query.set('sourceKind', params.sourceKind);
    if (params.taskId) query.set('taskId', params.taskId);
    if (params.workPath) query.set('workPath', params.workPath);
    const qs = query.toString();
    const path = `/document-review/files/${encodeURIComponent(fileId)}/preview${qs ? `?${qs}` : ''}`;
    return api.get(path).then(res => res.data);
  },

  listRevisions: (
    fileId: string
  ): Promise<ApiResponse<DocumentRevisionView[]>> =>
    api
      .get(`/document-review/files/${encodeURIComponent(fileId)}/revisions`)
      .then(res => res.data),

  createRevision: (
    fileId: string,
    input: {
      sourceKind?: DocumentReviewSourceKind;
      filename?: string;
      mimeType?: string;
      content?: string;
      contentBase64?: string;
      summary?: string;
      officeEdit?:
        | ManualOfficeEdit
        | {
            kind: 'docx_autosave';
            baseRevisionId: string;
            value: '';
            paragraphs: Record<string, string>;
          }
        | {
            kind: 'xlsx_autosave';
            baseRevisionId: string;
            value: '';
            cells: { sheetName: string; cell: string; value: string }[];
          };
    }
  ): Promise<
    ApiResponse<{
      preview: DocumentPreviewPayload;
      revision: DocumentRevisionView;
    }>
  > =>
    api
      .post(
        `/document-review/files/${encodeURIComponent(fileId)}/revisions`,
        input
      )
      .then(res => res.data),

  restoreRevision: (
    fileId: string,
    revisionId: string
  ): Promise<ApiResponse<DocumentPreviewPayload>> =>
    api
      .post(
        `/document-review/files/${encodeURIComponent(fileId)}/revisions/${encodeURIComponent(revisionId)}/restore`
      )
      .then(res => res.data),

  acquireLock: (
    fileId: string,
    reason?: string,
    ttlMs?: number
  ): Promise<ApiResponse<DocumentLockView>> =>
    api
      .put(`/document-review/files/${encodeURIComponent(fileId)}/lock`, {
        reason,
        ttlMs,
      })
      .then(res => res.data),

  releaseLock: (fileId: string): Promise<ApiResponse<{ released: boolean }>> =>
    api
      .delete(`/document-review/files/${encodeURIComponent(fileId)}/lock`)
      .then(res => res.data),

  listThreads: (
    fileId: string,
    includeResolved = false
  ): Promise<ApiResponse<DocumentCommentThreadView[]>> =>
    api
      .get(
        `/document-review/files/${encodeURIComponent(fileId)}/threads?includeResolved=${includeResolved ? 'true' : 'false'}`
      )
      .then(res => res.data),

  createThread: (
    fileId: string,
    input: CreateDocumentCommentInput
  ): Promise<ApiResponse<DocumentCommentActionResult>> =>
    api
      .post(
        `/document-review/files/${encodeURIComponent(fileId)}/threads`,
        input
      )
      .then(res => res.data),

  replyToThread: (
    threadId: string,
    input: ReplyDocumentCommentInput
  ): Promise<ApiResponse<DocumentCommentActionResult>> =>
    api
      .post(
        `/document-review/threads/${encodeURIComponent(threadId)}/replies`,
        input
      )
      .then(res => res.data),

  resolveThread: (
    threadId: string
  ): Promise<ApiResponse<DocumentCommentThreadView>> =>
    api
      .post(`/document-review/threads/${encodeURIComponent(threadId)}/resolve`)
      .then(res => res.data),

  reopenThread: (
    threadId: string
  ): Promise<ApiResponse<DocumentCommentThreadView>> =>
    api
      .post(`/document-review/threads/${encodeURIComponent(threadId)}/reopen`)
      .then(res => res.data),

  reanchorThread: (
    threadId: string,
    input: { revisionId?: string; anchor: DocumentAnchor }
  ): Promise<ApiResponse<DocumentCommentThreadView>> =>
    api
      .patch(
        `/document-review/threads/${encodeURIComponent(threadId)}/reanchor`,
        input
      )
      .then(res => res.data),

  getRevisionRawUrl: (
    fileId: string,
    revisionId: string,
    download = false
  ): string => {
    const base = API_BASE_URL.replace(/\/$/, '');
    const suffix = download ? '?download=1' : '';
    return `${base}/document-review/files/${encodeURIComponent(fileId)}/revisions/${encodeURIComponent(revisionId)}/raw${suffix}`;
  },

  fetchRevisionArrayBuffer: async (
    fileId: string,
    revisionId: string
  ): Promise<ArrayBuffer> => {
    const url = documentReviewApi.getRevisionRawUrl(fileId, revisionId, false);
    const token =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem('auth-token')
        : null;
    const res = await fetch(url, {
      credentials: 'include',
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch revision bytes (${res.status})`);
    }
    return res.arrayBuffer();
  },

  fetchRevisionBlob: async (
    fileId: string,
    revisionId: string,
    download = false
  ): Promise<Blob> => {
    const url = documentReviewApi.getRevisionRawUrl(
      fileId,
      revisionId,
      download
    );
    const token =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem('auth-token')
        : null;
    const res = await fetch(url, {
      credentials: 'include',
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (!res.ok) {
      throw new Error(`Failed to download revision (${res.status})`);
    }
    return res.blob();
  },
};
