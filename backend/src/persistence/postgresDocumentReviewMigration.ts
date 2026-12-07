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

import { createHash } from 'node:crypto';
import type { PostgresMigration } from './postgresMigrationTypes.js';

/**
 * PF01 document preview revisions/locks and PF02 anchored comment-to-edit
 * threads with @AI workflow lifecycle tracking.
 */
export const POSTGRES_DOCUMENT_REVIEW_SQL = `CREATE TABLE document_revisions (
  id text PRIMARY KEY,
  file_id text NOT NULL,
  source_kind text NOT NULL CHECK (source_kind IN ('document', 'work', 'artifact', 'storage')),
  owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision_number integer NOT NULL CHECK (revision_number >= 1),
  parent_revision_id text,
  blob_id text,
  mime_type text NOT NULL,
  filename text NOT NULL,
  size_bytes bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  sha256 text NOT NULL,
  created_by_user_id text,
  created_by_kind text NOT NULL CHECK (created_by_kind IN ('user', 'ai', 'system', 'restore')),
  summary text,
  diff_json text,
  preview_meta_json text,
  created_at bigint NOT NULL,
  UNIQUE (file_id, revision_number)
);

CREATE INDEX idx_document_revisions_file
  ON document_revisions(file_id, revision_number);

CREATE INDEX idx_document_revisions_owner
  ON document_revisions(owner_user_id, created_at);

CREATE TABLE document_locks (
  file_id text PRIMARY KEY,
  owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  locked_by_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason text,
  locked_at bigint NOT NULL,
  expires_at bigint
);

CREATE INDEX idx_document_locks_owner
  ON document_locks(owner_user_id, locked_at);

CREATE TABLE document_comment_threads (
  id text PRIMARY KEY,
  file_id text NOT NULL,
  owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision_id text NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  current_revision_id text NOT NULL REFERENCES document_revisions(id) ON DELETE CASCADE,
  anchor_kind text NOT NULL,
  anchor_json text NOT NULL,
  anchor_status text NOT NULL DEFAULT 'attached' CHECK (anchor_status IN ('attached', 'reanchored', 'conflict')),
  conflict_detail text,
  edit_intent text NOT NULL DEFAULT 'edit_content' CHECK (edit_intent IN ('annotate', 'edit_content')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'ai_processing', 'pending_review', 'resolved')),
  created_by_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  resolved_by_user_id text,
  resolved_at bigint,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);

CREATE INDEX idx_document_comment_threads_file
  ON document_comment_threads(file_id, status, updated_at);

CREATE INDEX idx_document_comment_threads_owner
  ON document_comment_threads(owner_user_id, status);

CREATE TABLE document_comment_messages (
  id text PRIMARY KEY,
  thread_id text NOT NULL REFERENCES document_comment_threads(id) ON DELETE CASCADE,
  author_user_id text,
  author_kind text NOT NULL CHECK (author_kind IN ('user', 'ai', 'system')),
  body text NOT NULL,
  mentions_ai smallint NOT NULL DEFAULT 0 CHECK (mentions_ai IN (0, 1)),
  target_revision_id text,
  diff_json text,
  created_at bigint NOT NULL
);

CREATE INDEX idx_document_comment_messages_thread
  ON document_comment_messages(thread_id, created_at);`;

const version = 32;
const name = 'document-preview-comments';

export const POSTGRES_DOCUMENT_REVIEW_MIGRATION: PostgresMigration =
  Object.freeze({
    version,
    name,
    checksum: createHash('sha256')
      .update(`${version}\n${name}\n${POSTGRES_DOCUMENT_REVIEW_SQL}`)
      .digest('hex'),
    sql: POSTGRES_DOCUMENT_REVIEW_SQL,
    rollbackPlan:
      'DROP TABLE document_comment_messages; DROP TABLE document_comment_threads; ' +
      'DROP TABLE document_locks; DROP TABLE document_revisions; delete ledger row 32.',
    minimumCompatibleVersion: 32,
  });
