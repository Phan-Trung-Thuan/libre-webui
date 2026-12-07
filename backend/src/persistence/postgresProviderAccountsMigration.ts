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
 * PF03 multi-account provider registry, hierarchical model deployments,
 * quota pools with multi-window accounting, and per-account usage attribution.
 */
export const POSTGRES_PROVIDER_ACCOUNTS_SQL = `ALTER TABLE plugin_usage_events ADD COLUMN account_id text;

CREATE TABLE provider_accounts (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plugin_id text NOT NULL,
  display_name text NOT NULL,
  auth_type text NOT NULL CHECK (auth_type IN ('api_key', 'oauth', 'device_login', 'local_cli', 'gateway')),
  billing_kind text NOT NULL CHECK (billing_kind IN ('api_usage', 'cli_subscription', 'local', 'gateway')),
  plan_name text,
  status text NOT NULL CHECK (status IN ('active', 'disabled', 'expired', 'revoked', 'rate_limited', 'error')),
  is_default smallint NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  encrypted_secret text,
  routing_auth_fingerprint text,
  token_expires_at bigint,
  last_checked_at bigint,
  last_check_status text,
  last_check_message text,
  last_error_at bigint,
  revoked_at bigint,
  metadata_json text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);

CREATE INDEX idx_provider_accounts_user_plugin
  ON provider_accounts(user_id, plugin_id, is_default, created_at);

CREATE INDEX idx_provider_accounts_status
  ON provider_accounts(status, token_expires_at);

CREATE TABLE provider_quota_pools (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES provider_accounts(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plugin_id text NOT NULL,
  pool_key text NOT NULL,
  display_name text NOT NULL,
  scope_kind text NOT NULL CHECK (scope_kind IN ('account', 'shared_models', 'model', 'reasoning_profile')),
  unit text NOT NULL CHECK (unit IN ('requests', 'tokens', 'compute_units', 'credits')),
  source_kind text NOT NULL CHECK (source_kind IN ('measured', 'estimated', 'unknown')),
  concurrency_limit bigint,
  concurrency_active bigint NOT NULL DEFAULT 0 CHECK (concurrency_active >= 0),
  status text NOT NULL CHECK (status IN ('available', 'near_limit', 'exhausted', 'restricted', 'unknown')),
  windows_json text NOT NULL,
  restriction_note text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (account_id, pool_key)
);

CREATE INDEX idx_provider_quota_pools_account
  ON provider_quota_pools(account_id);

CREATE INDEX idx_provider_quota_pools_user_plugin
  ON provider_quota_pools(user_id, plugin_id);

CREATE TABLE provider_model_deployments (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plugin_id text NOT NULL,
  account_id text NOT NULL REFERENCES provider_accounts(id) ON DELETE CASCADE,
  model_id text NOT NULL,
  canonical_id text NOT NULL,
  display_name text NOT NULL,
  capabilities_json text NOT NULL,
  reasoning_profiles_json text NOT NULL,
  quota_pool_id text REFERENCES provider_quota_pools(id) ON DELETE SET NULL,
  context_length bigint,
  enabled smallint NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  source text NOT NULL CHECK (source IN ('discovered', 'manifest', 'manual')),
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (account_id, model_id)
);

CREATE INDEX idx_provider_model_deployments_account
  ON provider_model_deployments(account_id);

CREATE INDEX idx_provider_model_deployments_user_plugin
  ON provider_model_deployments(user_id, plugin_id, canonical_id);

CREATE INDEX idx_plugin_usage_events_account
  ON plugin_usage_events(account_id, created_at);`;

const version = 31;
const name = 'provider-accounts-quotas';

export const POSTGRES_PROVIDER_ACCOUNTS_MIGRATION: PostgresMigration =
  Object.freeze({
    version,
    name,
    checksum: createHash('sha256')
      .update(`${version}\n${name}\n${POSTGRES_PROVIDER_ACCOUNTS_SQL}`)
      .digest('hex'),
    sql: POSTGRES_PROVIDER_ACCOUNTS_SQL,
    rollbackPlan:
      'DROP TABLE provider_model_deployments; DROP TABLE provider_quota_pools; ' +
      'DROP TABLE provider_accounts; DROP INDEX IF EXISTS idx_plugin_usage_events_account; ' +
      'ALTER TABLE plugin_usage_events DROP COLUMN account_id; delete ledger row 31. ' +
      'Providers revert to single-credential routing per user and plugin.',
    minimumCompatibleVersion: 31,
  });
