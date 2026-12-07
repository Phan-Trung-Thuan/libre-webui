/*
 * Libre WebUI
 * Copyright (C) 2025 Kroonen AI, Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 */

import type { PoolClient, QueryResultRow } from 'pg';
import type { PostgresDatabase } from './postgresDatabase.js';
import type {
  DocumentReviewRepository,
  ExtensionRepositories,
  PluginActivationRepository,
  PluginApprovalRepository,
  PluginCredentialRepository,
  PluginDefinitionRepository,
  PluginDiscoveryRepository,
  PluginUsageAggregate,
  PluginUsageRepository,
  PluginVariableRepository,
  ProviderAccountRepository,
  ProviderModelDeploymentRepository,
  ProviderQuotaPoolRepository,
  StoredDiscoveredCapabilityModels,
  StoredDiscoveredModels,
  StoredDocumentCommentMessage,
  StoredDocumentCommentThread,
  StoredDocumentLock,
  StoredDocumentRevision,
  StoredPluginApproval,
  StoredPluginCredential,
  StoredPluginDefinition,
  StoredPluginUsageEvent,
  StoredPluginVariable,
  StoredProviderAccount,
  StoredProviderModelDeployment,
  StoredProviderQuotaPool,
  StoredVoiceProfile,
  VoiceProfileRepository,
} from './extensionTypes.js';
import { VoiceProfileLimitError } from './extensionTypes.js';

type NumericRow = QueryResultRow & Record<string, unknown>;

const integer = (value: unknown, field: string): number => {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`PostgreSQL returned an invalid ${field}`);
  }
  return parsed;
};

const rowCount = (value: number | null): number => value ?? 0;

const credential = (row: NumericRow): StoredPluginCredential => ({
  ...(row as unknown as StoredPluginCredential),
  created_at: integer(row.created_at, 'credential created_at'),
  updated_at: integer(row.updated_at, 'credential updated_at'),
});

const variable = (row: NumericRow): StoredPluginVariable => ({
  ...(row as unknown as StoredPluginVariable),
  is_encrypted: integer(row.is_encrypted, 'variable encryption state'),
  created_at: integer(row.created_at, 'variable created_at'),
  updated_at: integer(row.updated_at, 'variable updated_at'),
});

const pluginDefinition = (row: NumericRow): StoredPluginDefinition => ({
  ...(row as unknown as StoredPluginDefinition),
  approved_at:
    row.approved_at === null
      ? null
      : integer(row.approved_at, 'plugin definition approved_at'),
  created_at: integer(row.created_at, 'plugin definition created_at'),
  updated_at: integer(row.updated_at, 'plugin definition updated_at'),
});

const voiceProfile = (row: NumericRow): StoredVoiceProfile => ({
  ...(row as unknown as StoredVoiceProfile),
  audio_size: integer(row.audio_size, 'voice audio_size'),
  consent_confirmed_at: integer(
    row.consent_confirmed_at,
    'voice consent_confirmed_at'
  ),
  consent_expires_at:
    row.consent_expires_at === null || row.consent_expires_at === undefined
      ? null
      : integer(row.consent_expires_at, 'voice consent_expires_at'),
  revoked_at:
    row.revoked_at === null || row.revoked_at === undefined
      ? null
      : integer(row.revoked_at, 'voice revoked_at'),
  transfer_count: integer(row.transfer_count ?? 0, 'voice transfer_count'),
  last_transfer_at:
    row.last_transfer_at === null || row.last_transfer_at === undefined
      ? null
      : integer(row.last_transfer_at, 'voice last_transfer_at'),
  created_at: integer(row.created_at, 'voice created_at'),
  updated_at: integer(row.updated_at, 'voice updated_at'),
});

const optionalInteger = (value: unknown, field: string): number | null =>
  value === null || value === undefined ? null : integer(value, field);

const providerAccount = (row: NumericRow): StoredProviderAccount => ({
  ...(row as unknown as StoredProviderAccount),
  is_default: integer(row.is_default, 'provider account is_default'),
  token_expires_at: optionalInteger(
    row.token_expires_at,
    'provider account token_expires_at'
  ),
  last_checked_at: optionalInteger(
    row.last_checked_at,
    'provider account last_checked_at'
  ),
  last_error_at: optionalInteger(
    row.last_error_at,
    'provider account last_error_at'
  ),
  revoked_at: optionalInteger(row.revoked_at, 'provider account revoked_at'),
  created_at: integer(row.created_at, 'provider account created_at'),
  updated_at: integer(row.updated_at, 'provider account updated_at'),
});

const providerQuotaPool = (row: NumericRow): StoredProviderQuotaPool => ({
  ...(row as unknown as StoredProviderQuotaPool),
  concurrency_limit: optionalInteger(
    row.concurrency_limit,
    'quota pool concurrency_limit'
  ),
  concurrency_active: integer(
    row.concurrency_active ?? 0,
    'quota pool concurrency_active'
  ),
  created_at: integer(row.created_at, 'quota pool created_at'),
  updated_at: integer(row.updated_at, 'quota pool updated_at'),
});

const providerModelDeployment = (
  row: NumericRow
): StoredProviderModelDeployment => ({
  ...(row as unknown as StoredProviderModelDeployment),
  context_length: optionalInteger(
    row.context_length,
    'deployment context_length'
  ),
  enabled: integer(row.enabled, 'deployment enabled'),
  created_at: integer(row.created_at, 'deployment created_at'),
  updated_at: integer(row.updated_at, 'deployment updated_at'),
});

const documentRevision = (row: NumericRow): StoredDocumentRevision => ({
  ...(row as unknown as StoredDocumentRevision),
  revision_number: integer(row.revision_number, 'revision number'),
  size_bytes: integer(row.size_bytes, 'revision size_bytes'),
  created_at: integer(row.created_at, 'revision created_at'),
});

const documentLock = (row: NumericRow): StoredDocumentLock => ({
  ...(row as unknown as StoredDocumentLock),
  locked_at: integer(row.locked_at, 'lock locked_at'),
  expires_at: optionalInteger(row.expires_at, 'lock expires_at'),
});

const documentCommentThread = (
  row: NumericRow
): StoredDocumentCommentThread => ({
  ...(row as unknown as StoredDocumentCommentThread),
  resolved_at: optionalInteger(row.resolved_at, 'thread resolved_at'),
  created_at: integer(row.created_at, 'thread created_at'),
  updated_at: integer(row.updated_at, 'thread updated_at'),
});

const documentCommentMessage = (
  row: NumericRow
): StoredDocumentCommentMessage => ({
  ...(row as unknown as StoredDocumentCommentMessage),
  mentions_ai: integer(row.mentions_ai, 'message mentions_ai'),
  created_at: integer(row.created_at, 'message created_at'),
});

class PostgresPluginDefinitionRepository implements PluginDefinitionRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async list(): Promise<StoredPluginDefinition[]> {
    const result = await this.database.query<NumericRow>(
      'SELECT * FROM plugin_definitions ORDER BY plugin_id ASC'
    );
    return result.rows.map(pluginDefinition);
  }

  async find(pluginId: string): Promise<StoredPluginDefinition | null> {
    const result = await this.database.query<NumericRow>(
      'SELECT * FROM plugin_definitions WHERE plugin_id = $1',
      [pluginId]
    );
    return result.rows[0] ? pluginDefinition(result.rows[0]) : null;
  }

  async replaceApproved(definition: StoredPluginDefinition): Promise<void> {
    if (
      definition.approved_by_user_id === null ||
      definition.approved_at === null
    ) {
      throw new Error('Shared plugin definition approval is required');
    }
    await this.database.transaction(async client => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`libre:plugin-definition:${definition.plugin_id}`]
      );
      await client.query(
        'DELETE FROM plugin_activations WHERE plugin_id = $1',
        [definition.plugin_id]
      );
      await client.query(
        'DELETE FROM plugin_definition_approvals WHERE plugin_id = $1',
        [definition.plugin_id]
      );
      await client.query(
        'DELETE FROM plugin_discovered_models WHERE plugin_id = $1',
        [definition.plugin_id]
      );
      await client.query(
        'DELETE FROM plugin_discovered_capability_models WHERE plugin_id = $1',
        [definition.plugin_id]
      );
      await client.query(
        `INSERT INTO plugin_definitions
           (plugin_id, definition_json, definition_fingerprint,
            approved_by_user_id, approved_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (plugin_id) DO UPDATE SET
           definition_json = EXCLUDED.definition_json,
           definition_fingerprint = EXCLUDED.definition_fingerprint,
           approved_by_user_id = EXCLUDED.approved_by_user_id,
           approved_at = EXCLUDED.approved_at,
           updated_at = EXCLUDED.updated_at`,
        [
          definition.plugin_id,
          definition.definition_json,
          definition.definition_fingerprint,
          definition.approved_by_user_id,
          definition.approved_at,
          definition.created_at,
          definition.updated_at,
        ]
      );
    });
  }

  async deleteWithState(pluginId: string): Promise<boolean> {
    return this.database.transaction(async client => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`libre:plugin-definition:${pluginId}`]
      );
      const existing = await client.query(
        'SELECT 1 FROM plugin_definitions WHERE plugin_id = $1 FOR UPDATE',
        [pluginId]
      );
      for (const table of [
        'plugin_activations',
        'plugin_definition_approvals',
        'plugin_variables',
        'plugin_credentials',
        'plugin_discovered_models',
        'plugin_discovered_capability_models',
        'provider_model_deployments',
        'provider_quota_pools',
        'provider_accounts',
      ]) {
        await client.query(`DELETE FROM ${table} WHERE plugin_id = $1`, [
          pluginId,
        ]);
      }
      await client.query(
        'DELETE FROM plugin_definitions WHERE plugin_id = $1',
        [pluginId]
      );
      return existing.rowCount === 1;
    });
  }
}

class PostgresPluginCredentialRepository implements PluginCredentialRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async find(
    pluginId: string,
    userId: string
  ): Promise<StoredPluginCredential | null> {
    const result = await this.database.query<NumericRow>(
      'SELECT * FROM plugin_credentials WHERE plugin_id = $1 AND user_id = $2',
      [pluginId, userId]
    );
    return result.rows[0] ? credential(result.rows[0]) : null;
  }

  async bindLegacy(id: string, fingerprint: string): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE plugin_credentials
          SET routing_auth_fingerprint = $1
        WHERE id = $2 AND routing_auth_fingerprint IS NULL`,
      [fingerprint, id]
    );
    return result.rowCount === 1;
  }

  async rebind(id: string, from: string, to: string): Promise<boolean> {
    const result = await this.database.query(
      `UPDATE plugin_credentials
          SET routing_auth_fingerprint = $1
        WHERE id = $2 AND routing_auth_fingerprint = $3`,
      [to, id, from]
    );
    return result.rowCount === 1;
  }

  async listByUser(userId: string): Promise<StoredPluginCredential[]> {
    const result = await this.database.query<NumericRow>(
      'SELECT * FROM plugin_credentials WHERE user_id = $1',
      [userId]
    );
    return result.rows.map(credential);
  }

  async upsert(record: StoredPluginCredential): Promise<void> {
    await this.database.query(
      `INSERT INTO plugin_credentials
         (id, user_id, plugin_id, api_key, routing_auth_fingerprint,
          created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_id, plugin_id) DO UPDATE SET
         api_key = EXCLUDED.api_key,
         routing_auth_fingerprint = EXCLUDED.routing_auth_fingerprint,
         updated_at = EXCLUDED.updated_at`,
      [
        record.id,
        record.user_id,
        record.plugin_id,
        record.api_key,
        record.routing_auth_fingerprint,
        record.created_at,
        record.updated_at,
      ]
    );
  }

  async delete(pluginId: string, userId: string): Promise<boolean> {
    return (
      rowCount(
        (
          await this.database.query(
            'DELETE FROM plugin_credentials WHERE plugin_id = $1 AND user_id = $2',
            [pluginId, userId]
          )
        ).rowCount
      ) > 0
    );
  }

  async deleteByUser(userId: string): Promise<number> {
    return rowCount(
      (
        await this.database.query(
          'DELETE FROM plugin_credentials WHERE user_id = $1',
          [userId]
        )
      ).rowCount
    );
  }

  async deleteByPlugin(pluginId: string): Promise<number> {
    return rowCount(
      (
        await this.database.query(
          'DELETE FROM plugin_credentials WHERE plugin_id = $1',
          [pluginId]
        )
      ).rowCount
    );
  }
}

class PostgresPluginVariableRepository implements PluginVariableRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async list(
    pluginId: string,
    userId: string
  ): Promise<StoredPluginVariable[]> {
    const result = await this.database.query<NumericRow>(
      'SELECT * FROM plugin_variables WHERE plugin_id = $1 AND user_id = $2',
      [pluginId, userId]
    );
    return result.rows.map(variable);
  }

  async apply(
    pluginId: string,
    userId: string,
    mutation: {
      unsetNames: readonly string[];
      upserts: readonly StoredPluginVariable[];
    }
  ): Promise<void> {
    await this.database.transaction(async client => {
      if (mutation.unsetNames.length > 0) {
        await client.query(
          `DELETE FROM plugin_variables
            WHERE plugin_id = $1 AND user_id = $2
              AND variable_name = ANY($3::text[])`,
          [pluginId, userId, [...mutation.unsetNames]]
        );
      }
      for (const record of mutation.upserts) {
        if (record.plugin_id !== pluginId || record.user_id !== userId) {
          throw new Error('Plugin variable mutation scope mismatch');
        }
        await client.query(
          `INSERT INTO plugin_variables
             (id, user_id, plugin_id, variable_name, variable_value,
              is_encrypted, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (user_id, plugin_id, variable_name) DO UPDATE SET
             variable_value = EXCLUDED.variable_value,
             is_encrypted = EXCLUDED.is_encrypted,
             updated_at = EXCLUDED.updated_at`,
          [
            record.id,
            record.user_id,
            record.plugin_id,
            record.variable_name,
            record.variable_value,
            record.is_encrypted,
            record.created_at,
            record.updated_at,
          ]
        );
      }
    });
  }

  async delete(pluginId: string, userId?: string): Promise<number> {
    const result = userId
      ? await this.database.query(
          'DELETE FROM plugin_variables WHERE plugin_id = $1 AND user_id = $2',
          [pluginId, userId]
        )
      : await this.database.query(
          'DELETE FROM plugin_variables WHERE plugin_id = $1',
          [pluginId]
        );
    return rowCount(result.rowCount);
  }

  async deleteByUser(userId: string): Promise<number> {
    return rowCount(
      (
        await this.database.query(
          'DELETE FROM plugin_variables WHERE user_id = $1',
          [userId]
        )
      ).rowCount
    );
  }
}

class PostgresPluginActivationRepository implements PluginActivationRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async listUserIds(): Promise<string[]> {
    const result = await this.database.query<{ id: string }>(
      'SELECT id FROM users'
    );
    return result.rows.map(row => row.id);
  }

  async list(userId: string): Promise<string[]> {
    const result = await this.database.query<{ plugin_id: string }>(
      'SELECT plugin_id FROM plugin_activations WHERE user_id = $1',
      [userId]
    );
    return result.rows.map(row => row.plugin_id);
  }

  async activate(
    pluginId: string,
    userId: string,
    activatedAt: number
  ): Promise<void> {
    await this.database.query(
      `INSERT INTO plugin_activations (user_id, plugin_id, activated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, plugin_id) DO UPDATE SET
         activated_at = EXCLUDED.activated_at`,
      [userId, pluginId, activatedAt]
    );
  }

  async deactivate(
    pluginId: string | undefined,
    userId: string
  ): Promise<number> {
    const result = pluginId
      ? await this.database.query(
          'DELETE FROM plugin_activations WHERE user_id = $1 AND plugin_id = $2',
          [userId, pluginId]
        )
      : await this.database.query(
          'DELETE FROM plugin_activations WHERE user_id = $1',
          [userId]
        );
    return rowCount(result.rowCount);
  }

  async deleteByPlugin(pluginId: string): Promise<number> {
    return rowCount(
      (
        await this.database.query(
          'DELETE FROM plugin_activations WHERE plugin_id = $1',
          [pluginId]
        )
      ).rowCount
    );
  }

  async migrateLegacy(
    activations: ReadonlyMap<string, readonly string[]>,
    migratedAt: number,
    markerKey: string
  ): Promise<boolean> {
    return this.database.transaction(async client => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`libre:plugin-activation-migration:${markerKey}`]
      );
      const marker = await client.query<{ value: string }>(
        'SELECT value FROM system_settings WHERE key = $1 FOR UPDATE',
        [markerKey]
      );
      if (marker.rows[0]?.value === 'true') return false;
      const users = new Set(
        (
          await client.query<{ id: string }>('SELECT id FROM users FOR SHARE')
        ).rows.map(row => row.id)
      );
      for (const [userId, pluginIds] of activations) {
        if (!users.has(userId)) continue;
        for (const pluginId of pluginIds) {
          await client.query(
            `INSERT INTO plugin_activations
               (user_id, plugin_id, activated_at)
             VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
            [userId, pluginId, migratedAt]
          );
        }
      }
      await client.query(
        `INSERT INTO system_settings (key, value, updated_at)
         VALUES ($1, 'true', $2)
         ON CONFLICT (key) DO UPDATE SET
           value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
        [markerKey, migratedAt]
      );
      return true;
    });
  }
}

class PostgresPluginApprovalRepository implements PluginApprovalRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async find(pluginId: string): Promise<StoredPluginApproval | null> {
    const result = await this.database.query<
      StoredPluginApproval & QueryResultRow
    >('SELECT * FROM plugin_definition_approvals WHERE plugin_id = $1', [
      pluginId,
    ]);
    const row = result.rows[0];
    return row
      ? { ...row, approved_at: integer(row.approved_at, 'approval timestamp') }
      : null;
  }

  async upsert(approval: StoredPluginApproval): Promise<void> {
    await this.database.query(
      `INSERT INTO plugin_definition_approvals
         (plugin_id, definition_fingerprint, source_path,
          approved_by_user_id, approved_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (plugin_id) DO UPDATE SET
         definition_fingerprint = EXCLUDED.definition_fingerprint,
         source_path = EXCLUDED.source_path,
         approved_by_user_id = EXCLUDED.approved_by_user_id,
         approved_at = EXCLUDED.approved_at`,
      [
        approval.plugin_id,
        approval.definition_fingerprint,
        approval.source_path,
        approval.approved_by_user_id,
        approval.approved_at,
      ]
    );
  }

  async delete(pluginId: string): Promise<boolean> {
    return (
      rowCount(
        (
          await this.database.query(
            'DELETE FROM plugin_definition_approvals WHERE plugin_id = $1',
            [pluginId]
          )
        ).rowCount
      ) > 0
    );
  }

  async revokeConsent(pluginId: string): Promise<void> {
    await this.database.transaction(async client => {
      await client.query(
        'DELETE FROM plugin_activations WHERE plugin_id = $1',
        [pluginId]
      );
      await client.query(
        'DELETE FROM plugin_definition_approvals WHERE plugin_id = $1',
        [pluginId]
      );
    });
  }
}

class PostgresPluginDiscoveryRepository implements PluginDiscoveryRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async get(
    pluginId: string,
    userId: string
  ): Promise<StoredDiscoveredModels | null> {
    const result = await this.database.query<NumericRow>(
      'SELECT * FROM plugin_discovered_models WHERE user_id = $1 AND plugin_id = $2',
      [userId, pluginId]
    );
    return result.rows[0]
      ? ({
          ...result.rows[0],
          updated_at: integer(result.rows[0].updated_at, 'discovery timestamp'),
        } as unknown as StoredDiscoveredModels)
      : null;
  }

  async upsert(record: StoredDiscoveredModels): Promise<void> {
    await this.database.query(
      `INSERT INTO plugin_discovered_models
         (user_id, plugin_id, models_json, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, plugin_id) DO UPDATE SET
         models_json = EXCLUDED.models_json,
         updated_at = EXCLUDED.updated_at`,
      [record.user_id, record.plugin_id, record.models_json, record.updated_at]
    );
  }

  async getCapability(
    pluginId: string,
    capability: StoredDiscoveredCapabilityModels['capability'],
    userId: string
  ): Promise<StoredDiscoveredCapabilityModels | null> {
    const result = await this.database.query<NumericRow>(
      `SELECT * FROM plugin_discovered_capability_models
        WHERE user_id = $1 AND plugin_id = $2 AND capability = $3`,
      [userId, pluginId, capability]
    );
    return result.rows[0]
      ? ({
          ...result.rows[0],
          updated_at: integer(result.rows[0].updated_at, 'discovery timestamp'),
        } as unknown as StoredDiscoveredCapabilityModels)
      : null;
  }

  async upsertCapability(
    record: StoredDiscoveredCapabilityModels
  ): Promise<void> {
    await this.database.query(
      `INSERT INTO plugin_discovered_capability_models
         (user_id, plugin_id, capability, models_json, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, plugin_id, capability) DO UPDATE SET
         models_json = EXCLUDED.models_json,
         updated_at = EXCLUDED.updated_at`,
      [
        record.user_id,
        record.plugin_id,
        record.capability,
        record.models_json,
        record.updated_at,
      ]
    );
  }

  async delete(pluginId: string, userId?: string): Promise<void> {
    await this.database.transaction(async client => {
      for (const table of [
        'plugin_discovered_models',
        'plugin_discovered_capability_models',
      ]) {
        if (userId) {
          await client.query(
            `DELETE FROM ${table} WHERE plugin_id = $1 AND user_id = $2`,
            [pluginId, userId]
          );
        } else {
          await client.query(`DELETE FROM ${table} WHERE plugin_id = $1`, [
            pluginId,
          ]);
        }
      }
    });
  }
}

const postgresTotalsSql = `SELECT
  COUNT(*)::text AS calls,
  COUNT(*) FILTER (WHERE status = 'success')::text AS successful_calls,
  COUNT(*) FILTER (WHERE status = 'error')::text AS failed_calls,
  COUNT(*) FILTER (WHERE status = 'cancelled')::text AS cancelled_calls,
  COUNT(*) FILTER (WHERE total_tokens IS NOT NULL)::text AS metered_calls,
  COALESCE(SUM(prompt_tokens), 0)::text AS prompt_tokens,
  COALESCE(SUM(completion_tokens), 0)::text AS completion_tokens,
  COALESCE(SUM(total_tokens), 0)::text AS reported_tokens,
  COALESCE(ROUND(AVG(duration_ms)), 0)::text AS average_latency_ms,
  COUNT(DISTINCT user_id)::text AS unique_users
FROM plugin_usage_events WHERE created_at >= $1 AND created_at <= $2`;

class PostgresPluginUsageRepository implements PluginUsageRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async recordAndPrune(
    event: StoredPluginUsageEvent,
    retainFrom: number
  ): Promise<void> {
    await this.database.transaction(async client => {
      await client.query(
        'DELETE FROM plugin_usage_events WHERE created_at < $1',
        [retainFrom]
      );
      await client.query(
        `INSERT INTO plugin_usage_events
           (id, user_id, plugin_id, plugin_name, capability, model, account_id,
            status, prompt_tokens, completion_tokens, total_tokens, input_units,
            output_units, unit_kind, duration_ms, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
                 $13, $14, $15, $16)`,
        [
          event.id,
          event.user_id,
          event.plugin_id,
          event.plugin_name,
          event.capability,
          event.model,
          event.account_id ?? null,
          event.status,
          event.prompt_tokens,
          event.completion_tokens,
          event.total_tokens,
          event.input_units,
          event.output_units,
          event.unit_kind,
          event.duration_ms,
          event.created_at,
        ]
      );
    });
  }

  async totals(from: number, to: number): Promise<PluginUsageAggregate> {
    const result = await this.database.query<NumericRow>(postgresTotalsSql, [
      from,
      to,
    ]);
    const row = result.rows[0] || {};
    return {
      calls: integer(row.calls || 0, 'usage calls'),
      successful_calls: integer(row.successful_calls || 0, 'successful calls'),
      failed_calls: integer(row.failed_calls || 0, 'failed calls'),
      cancelled_calls: integer(row.cancelled_calls || 0, 'cancelled calls'),
      metered_calls: integer(row.metered_calls || 0, 'metered calls'),
      prompt_tokens: integer(row.prompt_tokens || 0, 'prompt tokens'),
      completion_tokens: integer(
        row.completion_tokens || 0,
        'completion tokens'
      ),
      reported_tokens: integer(row.reported_tokens || 0, 'reported tokens'),
      average_latency_ms: integer(
        row.average_latency_ms || 0,
        'average latency'
      ),
      unique_users: integer(row.unique_users || 0, 'unique users'),
    };
  }

  private async rows(sql: string, parameters: readonly unknown[]) {
    return (await this.database.query(sql, parameters)).rows as Array<
      Record<string, unknown>
    >;
  }

  series(from: number, to: number, bucketMs: number) {
    return this.rows(
      `SELECT floor((created_at - $1)::numeric / $2)::bigint AS bucket,
              COUNT(*)::text AS calls,
              COALESCE(SUM(total_tokens), 0)::text AS tokens,
              COUNT(*) FILTER (WHERE status = 'error')::text AS errors
         FROM plugin_usage_events WHERE created_at >= $1 AND created_at <= $3
        GROUP BY bucket ORDER BY bucket ASC`,
      [from, bucketMs, to]
    );
  }

  modelSeries(
    from: number,
    to: number,
    bucketMs: number,
    maximumModels: number,
    focusedModel?: string
  ) {
    return this.rows(
      `WITH top_models AS (
         SELECT model, COUNT(*) AS calls
           FROM plugin_usage_events
          WHERE created_at >= $1 AND created_at <= $3
          GROUP BY model
          ORDER BY COUNT(*) DESC, model COLLATE "C" ASC LIMIT $4
       ), selected_models AS (
         SELECT model, calls FROM top_models
         UNION
         SELECT model, COUNT(*) AS calls
           FROM plugin_usage_events
          WHERE created_at >= $1 AND created_at <= $3 AND model = $5
          GROUP BY model
       )
       SELECT floor((events.created_at - $1)::numeric / $2)::bigint AS bucket,
              selected_models.model, COUNT(*)::text AS calls,
              COALESCE(SUM(events.total_tokens), 0)::text AS tokens,
              COUNT(*) FILTER (WHERE events.status = 'error')::text AS errors
         FROM plugin_usage_events AS events
         LEFT JOIN selected_models ON selected_models.model = events.model
        WHERE events.created_at >= $1 AND events.created_at <= $3
        GROUP BY bucket, selected_models.model
        ORDER BY selected_models.model IS NULL ASC, MAX(selected_models.calls) DESC,
                 selected_models.model COLLATE "C" ASC, bucket ASC`,
      [from, bucketMs, to, maximumModels, focusedModel ?? null]
    );
  }

  plugins(from: number, to: number) {
    return this.rows(
      `SELECT plugin_id, plugin_name, COUNT(*)::text AS calls,
              COALESCE(SUM(total_tokens), 0)::text AS tokens,
              COUNT(*) FILTER (WHERE status <> 'success')::text AS errors,
              COALESCE(ROUND(AVG(duration_ms)), 0)::text AS average_latency_ms
         FROM plugin_usage_events WHERE created_at >= $1 AND created_at <= $2
        GROUP BY plugin_id, plugin_name
        ORDER BY COUNT(*) DESC, COALESCE(SUM(total_tokens), 0) DESC LIMIT 50`,
      [from, to]
    );
  }

  models(from: number, to: number) {
    return this.rows(
      `SELECT model, plugin_id, plugin_name, COUNT(*)::text AS calls,
              COALESCE(SUM(total_tokens), 0)::text AS tokens,
              COUNT(*) FILTER (WHERE status <> 'success')::text AS errors,
              COALESCE(ROUND(AVG(duration_ms)), 0)::text AS average_latency_ms
         FROM plugin_usage_events WHERE created_at >= $1 AND created_at <= $2
        GROUP BY model, plugin_id, plugin_name
        ORDER BY COUNT(*) DESC, COALESCE(SUM(total_tokens), 0) DESC LIMIT 100`,
      [from, to]
    );
  }

  agentUsage(from: number, to: number, agentIds: readonly string[]) {
    if (agentIds.length === 0) return Promise.resolve([]);
    return this.rows(
      `WITH agent_events AS (
         SELECT substr(plugin_id, 11) AS agent_id,
                model, total_tokens, status, duration_ms
           FROM plugin_usage_events
          WHERE created_at >= $1 AND created_at <= $2
            AND plugin_id = ANY($3::text[])
       ), agent_totals AS (
         SELECT agent_id, NULL AS model, COUNT(*) AS calls,
                COALESCE(SUM(total_tokens), 0) AS tokens,
                SUM(CASE WHEN status <> 'success' THEN 1 ELSE 0 END) AS errors,
                COUNT(total_tokens) AS metered_calls,
                ROUND(AVG(duration_ms)) AS average_latency_ms
           FROM agent_events GROUP BY agent_id
       ), model_totals AS (
         SELECT agent_id, model, COUNT(*) AS calls,
                COALESCE(SUM(total_tokens), 0) AS tokens,
                SUM(CASE WHEN status <> 'success' THEN 1 ELSE 0 END) AS errors,
                COUNT(total_tokens) AS metered_calls,
                ROUND(AVG(duration_ms)) AS average_latency_ms
           FROM agent_events GROUP BY agent_id, model
       ), ranked_models AS (
         SELECT *, ROW_NUMBER() OVER (
           PARTITION BY agent_id ORDER BY calls DESC, tokens DESC, model COLLATE "C" ASC
         ) AS model_rank FROM model_totals
       ), summaries AS (
         SELECT * FROM agent_totals
         UNION ALL
         SELECT agent_id, model, calls, tokens, errors, metered_calls, average_latency_ms
           FROM ranked_models WHERE model_rank <= 20
       )
       SELECT * FROM summaries
        ORDER BY agent_id ASC, model IS NOT NULL ASC, calls DESC, tokens DESC, model COLLATE "C" ASC`,
      [from, to, agentIds.map(id => `agent-cli:${id}`)]
    );
  }

  heatmap(from: number, to: number, bucketMs: number) {
    return this.rows(
      `SELECT floor((created_at - $1)::numeric / $2)::bigint AS bucket,
              model, COUNT(*)::text AS calls
         FROM plugin_usage_events WHERE created_at >= $1 AND created_at <= $3
        GROUP BY bucket, model ORDER BY bucket ASC, COUNT(*) DESC`,
      [from, bucketMs, to]
    );
  }

  capabilities(from: number, to: number) {
    return this.rows(
      `SELECT capability, COUNT(*)::text AS calls,
              COALESCE(SUM(total_tokens), 0)::text AS tokens,
              COALESCE(SUM(input_units), 0)::text AS input_units,
              COALESCE(SUM(output_units), 0)::text AS output_units
         FROM plugin_usage_events WHERE created_at >= $1 AND created_at <= $2
        GROUP BY capability ORDER BY COUNT(*) DESC`,
      [from, to]
    );
  }

  async listSince(
    from: number,
    maximum: number
  ): Promise<StoredPluginUsageEvent[]> {
    const result = await this.database.query<NumericRow>(
      `SELECT * FROM plugin_usage_events
        WHERE created_at >= $1
        ORDER BY created_at ASC, id ASC
        LIMIT $2`,
      [from, maximum]
    );
    return result.rows.map(row => ({
      ...(row as unknown as StoredPluginUsageEvent),
      prompt_tokens:
        row.prompt_tokens === null
          ? null
          : integer(row.prompt_tokens, 'usage prompt_tokens'),
      completion_tokens:
        row.completion_tokens === null
          ? null
          : integer(row.completion_tokens, 'usage completion_tokens'),
      total_tokens:
        row.total_tokens === null
          ? null
          : integer(row.total_tokens, 'usage total_tokens'),
      input_units: integer(row.input_units ?? 0, 'usage input_units'),
      output_units: integer(row.output_units ?? 0, 'usage output_units'),
      duration_ms: integer(row.duration_ms ?? 0, 'usage duration_ms'),
      created_at: integer(row.created_at, 'usage created_at'),
    }));
  }
}

class PostgresVoiceProfileRepository implements VoiceProfileRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async list(
    userId: string,
    filters: { pluginId?: string; model?: string },
    maximum: number
  ): Promise<StoredVoiceProfile[]> {
    const values: unknown[] = [userId];
    const conditions = ['user_id = $1'];
    if (filters.pluginId) {
      values.push(filters.pluginId);
      conditions.push(`plugin_id = $${values.length}`);
    }
    if (filters.model) {
      values.push(filters.model);
      conditions.push(`model = $${values.length}`);
    }
    values.push(maximum);
    const result = await this.database.query<NumericRow>(
      `SELECT * FROM voice_profiles WHERE ${conditions.join(' AND ')}
       ORDER BY updated_at DESC, id ASC LIMIT $${values.length}`,
      values
    );
    return result.rows.map(voiceProfile);
  }

  async find(id: string, userId: string): Promise<StoredVoiceProfile | null> {
    const result = await this.database.query<NumericRow>(
      'SELECT * FROM voice_profiles WHERE id = $1 AND user_id = $2',
      [id, userId]
    );
    return result.rows[0] ? voiceProfile(result.rows[0]) : null;
  }

  async insertWithLimits(
    profile: StoredVoiceProfile,
    limits: {
      maximumProfiles: number;
      maximumTotalAudioBytes: number;
      additionalAudioBytes: number;
    }
  ): Promise<void> {
    await this.database.transaction(async client => {
      const owner = await client.query(
        'SELECT id FROM users WHERE id = $1 FOR UPDATE',
        [profile.user_id]
      );
      if (owner.rowCount !== 1)
        throw new Error('Voice profile owner not found');
      const usage = await client.query<{ count: string; bytes: string }>(
        `SELECT COUNT(*)::text AS count,
                COALESCE(SUM(audio_size), 0)::text AS bytes
           FROM voice_profiles WHERE user_id = $1`,
        [profile.user_id]
      );
      if (Number(usage.rows[0]?.count || 0) >= limits.maximumProfiles) {
        throw new VoiceProfileLimitError('count');
      }
      if (
        Number(usage.rows[0]?.bytes || 0) + limits.additionalAudioBytes >
        limits.maximumTotalAudioBytes
      ) {
        throw new VoiceProfileLimitError('bytes');
      }
      const duplicate = await client.query(
        `SELECT 1 FROM voice_profiles
          WHERE user_id = $1 AND plugin_id = $2 AND model = $3
            AND name_lookup = $4`,
        [profile.user_id, profile.plugin_id, profile.model, profile.name_lookup]
      );
      if (duplicate.rowCount === 1) {
        throw new VoiceProfileLimitError('duplicate');
      }
      await client.query(
        `INSERT INTO voice_profiles
           (id, user_id, name, name_lookup, plugin_id, model, reference_audio,
            reference_text, routing_fingerprint, audio_mime_type, audio_format,
            audio_size, consent_confirmed_at, consent_expires_at, created_at,
            updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
                 $13, $14, $15, $16)`,
        [
          profile.id,
          profile.user_id,
          profile.name,
          profile.name_lookup,
          profile.plugin_id,
          profile.model,
          profile.reference_audio,
          profile.reference_text,
          profile.routing_fingerprint,
          profile.audio_mime_type,
          profile.audio_format,
          profile.audio_size,
          profile.consent_confirmed_at,
          profile.consent_expires_at,
          profile.created_at,
          profile.updated_at,
        ]
      );
    });
  }

  async delete(id: string, userId: string): Promise<boolean> {
    return (
      rowCount(
        (
          await this.database.query(
            'DELETE FROM voice_profiles WHERE id = $1 AND user_id = $2',
            [id, userId]
          )
        ).rowCount
      ) > 0
    );
  }

  async revoke(
    id: string,
    userId: string,
    revokedAt: number
  ): Promise<boolean> {
    return (
      rowCount(
        (
          await this.database.query(
            `UPDATE voice_profiles
               SET revoked_at = $1, updated_at = $2
             WHERE id = $3 AND user_id = $4 AND revoked_at IS NULL`,
            [revokedAt, revokedAt, id, userId]
          )
        ).rowCount
      ) > 0
    );
  }

  async recordTransfer(
    id: string,
    userId: string,
    transferredAt: number
  ): Promise<boolean> {
    return (
      rowCount(
        (
          await this.database.query(
            `UPDATE voice_profiles
               SET transfer_count = transfer_count + 1, last_transfer_at = $1
             WHERE id = $2 AND user_id = $3`,
            [transferredAt, id, userId]
          )
        ).rowCount
      ) > 0
    );
  }
}

class PostgresProviderAccountRepository implements ProviderAccountRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async listByUser(
    userId: string,
    pluginId?: string
  ): Promise<StoredProviderAccount[]> {
    const result = pluginId
      ? await this.database.query<NumericRow>(
          `SELECT * FROM provider_accounts
            WHERE user_id = $1 AND plugin_id = $2
            ORDER BY is_default DESC, created_at ASC, id ASC`,
          [userId, pluginId]
        )
      : await this.database.query<NumericRow>(
          `SELECT * FROM provider_accounts
            WHERE user_id = $1
            ORDER BY plugin_id ASC, is_default DESC, created_at ASC, id ASC`,
          [userId]
        );
    return result.rows.map(providerAccount);
  }

  async listByPlugin(pluginId: string): Promise<StoredProviderAccount[]> {
    const result = await this.database.query<NumericRow>(
      `SELECT * FROM provider_accounts
        WHERE plugin_id = $1
        ORDER BY created_at ASC, id ASC`,
      [pluginId]
    );
    return result.rows.map(providerAccount);
  }

  async findById(
    id: string,
    userId: string
  ): Promise<StoredProviderAccount | null> {
    const result = await this.database.query<NumericRow>(
      'SELECT * FROM provider_accounts WHERE id = $1 AND user_id = $2',
      [id, userId]
    );
    return result.rows[0] ? providerAccount(result.rows[0]) : null;
  }

  async findDefault(
    userId: string,
    pluginId: string
  ): Promise<StoredProviderAccount | null> {
    const result = await this.database.query<NumericRow>(
      `SELECT * FROM provider_accounts
        WHERE user_id = $1 AND plugin_id = $2 AND is_default = 1
        LIMIT 1`,
      [userId, pluginId]
    );
    return result.rows[0] ? providerAccount(result.rows[0]) : null;
  }

  async listExpiring(
    beforeTimestamp: number
  ): Promise<StoredProviderAccount[]> {
    const result = await this.database.query<NumericRow>(
      `SELECT * FROM provider_accounts
        WHERE token_expires_at IS NOT NULL
          AND token_expires_at <= $1
          AND status NOT IN ('revoked', 'disabled')
        ORDER BY token_expires_at ASC, id ASC`,
      [beforeTimestamp]
    );
    return result.rows.map(providerAccount);
  }

  async insert(record: StoredProviderAccount): Promise<void> {
    await this.database.transaction(async client => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`libre:provider-account:${record.user_id}:${record.plugin_id}`]
      );
      if (record.is_default === 1) {
        await client.query(
          `UPDATE provider_accounts
              SET is_default = 0
            WHERE user_id = $1 AND plugin_id = $2 AND is_default = 1`,
          [record.user_id, record.plugin_id]
        );
      }
      await client.query(
        `INSERT INTO provider_accounts
           (id, user_id, plugin_id, display_name, auth_type, billing_kind,
            plan_name, status, is_default, encrypted_secret,
            routing_auth_fingerprint, token_expires_at, last_checked_at,
            last_check_status, last_check_message, last_error_at, revoked_at,
            metadata_json, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                 $14, $15, $16, $17, $18, $19, $20)`,
        [
          record.id,
          record.user_id,
          record.plugin_id,
          record.display_name,
          record.auth_type,
          record.billing_kind,
          record.plan_name,
          record.status,
          record.is_default,
          record.encrypted_secret,
          record.routing_auth_fingerprint,
          record.token_expires_at,
          record.last_checked_at,
          record.last_check_status,
          record.last_check_message,
          record.last_error_at,
          record.revoked_at,
          record.metadata_json,
          record.created_at,
          record.updated_at,
        ]
      );
    });
  }

  async update(
    id: string,
    userId: string,
    patch: Partial<Omit<StoredProviderAccount, 'id' | 'user_id' | 'created_at'>>
  ): Promise<StoredProviderAccount | null> {
    const allowedColumns: ReadonlyArray<
      keyof Omit<StoredProviderAccount, 'id' | 'user_id' | 'created_at'>
    > = [
      'plugin_id',
      'display_name',
      'auth_type',
      'billing_kind',
      'plan_name',
      'status',
      'is_default',
      'encrypted_secret',
      'routing_auth_fingerprint',
      'token_expires_at',
      'last_checked_at',
      'last_check_status',
      'last_check_message',
      'last_error_at',
      'revoked_at',
      'metadata_json',
      'updated_at',
    ];
    return this.database.transaction(async client => {
      const existingResult = await client.query<NumericRow>(
        'SELECT * FROM provider_accounts WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [id, userId]
      );
      const existing = existingResult.rows[0]
        ? providerAccount(existingResult.rows[0])
        : null;
      if (!existing) return null;

      const targetPluginId = patch.plugin_id ?? existing.plugin_id;
      if (patch.is_default === 1 && existing.status !== 'revoked') {
        await client.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [`libre:provider-account:${userId}:${targetPluginId}`]
        );
        await client.query(
          `UPDATE provider_accounts
              SET is_default = 0
            WHERE user_id = $1 AND plugin_id = $2 AND id <> $3 AND is_default = 1`,
          [userId, targetPluginId, id]
        );
      }

      const assignments: string[] = [];
      const values: unknown[] = [];
      for (const column of allowedColumns) {
        if (column in patch && patch[column] !== undefined) {
          values.push(patch[column]);
          assignments.push(`${column} = $${values.length}`);
        }
      }
      if (assignments.length === 0) return existing;

      values.push(id, userId);
      const updated = await client.query<NumericRow>(
        `UPDATE provider_accounts
            SET ${assignments.join(', ')}
          WHERE id = $${values.length - 1} AND user_id = $${values.length}
          RETURNING *`,
        values
      );
      return updated.rows[0] ? providerAccount(updated.rows[0]) : null;
    });
  }

  async setDefaultAtomic(
    id: string,
    userId: string,
    pluginId: string,
    updatedAt: number
  ): Promise<boolean> {
    return this.database.transaction(async client => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`libre:provider-account:${userId}:${pluginId}`]
      );
      const target = await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM provider_accounts
          WHERE id = $1 AND user_id = $2 AND plugin_id = $3
          FOR UPDATE`,
        [id, userId, pluginId]
      );
      const row = target.rows[0];
      if (!row || row.status === 'revoked') {
        return false;
      }
      await client.query(
        `UPDATE provider_accounts
            SET is_default = 0
          WHERE user_id = $1 AND plugin_id = $2 AND is_default = 1`,
        [userId, pluginId]
      );
      const updated = await client.query(
        `UPDATE provider_accounts
            SET is_default = 1, updated_at = $1
          WHERE id = $2 AND user_id = $3 AND plugin_id = $4`,
        [updatedAt, id, userId, pluginId]
      );
      return updated.rowCount === 1;
    });
  }

  async revoke(
    id: string,
    userId: string,
    revokedAt: number
  ): Promise<boolean> {
    return (
      rowCount(
        (
          await this.database.query(
            `UPDATE provider_accounts
                SET status = 'revoked',
                    is_default = 0,
                    encrypted_secret = NULL,
                    routing_auth_fingerprint = NULL,
                    revoked_at = $1,
                    last_checked_at = $1,
                    last_check_status = 'revoked',
                    last_check_message = 'Account session revoked',
                    updated_at = $1
              WHERE id = $2 AND user_id = $3`,
            [revokedAt, id, userId]
          )
        ).rowCount
      ) > 0
    );
  }

  async delete(id: string, userId: string): Promise<boolean> {
    return (
      rowCount(
        (
          await this.database.query(
            'DELETE FROM provider_accounts WHERE id = $1 AND user_id = $2',
            [id, userId]
          )
        ).rowCount
      ) > 0
    );
  }

  async deleteByUser(userId: string): Promise<number> {
    return rowCount(
      (
        await this.database.query(
          'DELETE FROM provider_accounts WHERE user_id = $1',
          [userId]
        )
      ).rowCount
    );
  }

  async deleteByPlugin(pluginId: string): Promise<number> {
    return rowCount(
      (
        await this.database.query(
          'DELETE FROM provider_accounts WHERE plugin_id = $1',
          [pluginId]
        )
      ).rowCount
    );
  }
}

class PostgresProviderQuotaPoolRepository implements ProviderQuotaPoolRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async listByUser(
    userId: string,
    pluginId?: string
  ): Promise<StoredProviderQuotaPool[]> {
    const result = pluginId
      ? await this.database.query<NumericRow>(
          `SELECT * FROM provider_quota_pools
            WHERE user_id = $1 AND plugin_id = $2
            ORDER BY account_id ASC, created_at ASC, pool_key ASC`,
          [userId, pluginId]
        )
      : await this.database.query<NumericRow>(
          `SELECT * FROM provider_quota_pools
            WHERE user_id = $1
            ORDER BY plugin_id ASC, account_id ASC, created_at ASC, pool_key ASC`,
          [userId]
        );
    return result.rows.map(providerQuotaPool);
  }

  async listByAccount(
    accountId: string,
    userId: string
  ): Promise<StoredProviderQuotaPool[]> {
    const result = await this.database.query<NumericRow>(
      `SELECT * FROM provider_quota_pools
        WHERE account_id = $1 AND user_id = $2
        ORDER BY created_at ASC, pool_key ASC`,
      [accountId, userId]
    );
    return result.rows.map(providerQuotaPool);
  }

  async findById(
    id: string,
    userId: string
  ): Promise<StoredProviderQuotaPool | null> {
    const result = await this.database.query<NumericRow>(
      'SELECT * FROM provider_quota_pools WHERE id = $1 AND user_id = $2',
      [id, userId]
    );
    return result.rows[0] ? providerQuotaPool(result.rows[0]) : null;
  }

  async findByKey(
    accountId: string,
    poolKey: string,
    userId: string
  ): Promise<StoredProviderQuotaPool | null> {
    const result = await this.database.query<NumericRow>(
      `SELECT * FROM provider_quota_pools
        WHERE account_id = $1 AND pool_key = $2 AND user_id = $3`,
      [accountId, poolKey, userId]
    );
    return result.rows[0] ? providerQuotaPool(result.rows[0]) : null;
  }

  async upsert(record: StoredProviderQuotaPool): Promise<void> {
    await this.database.query(
      `INSERT INTO provider_quota_pools
         (id, account_id, user_id, plugin_id, pool_key, display_name,
          scope_kind, unit, source_kind, concurrency_limit,
          concurrency_active, status, windows_json, restriction_note,
          created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
               $14, $15, $16)
       ON CONFLICT (account_id, pool_key) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         scope_kind = EXCLUDED.scope_kind,
         unit = EXCLUDED.unit,
         source_kind = EXCLUDED.source_kind,
         concurrency_limit = EXCLUDED.concurrency_limit,
         concurrency_active = EXCLUDED.concurrency_active,
         status = EXCLUDED.status,
         windows_json = EXCLUDED.windows_json,
         restriction_note = EXCLUDED.restriction_note,
         updated_at = EXCLUDED.updated_at`,
      [
        record.id,
        record.account_id,
        record.user_id,
        record.plugin_id,
        record.pool_key,
        record.display_name,
        record.scope_kind,
        record.unit,
        record.source_kind,
        record.concurrency_limit,
        record.concurrency_active,
        record.status,
        record.windows_json,
        record.restriction_note,
        record.created_at,
        record.updated_at,
      ]
    );
  }

  async adjustConcurrency(
    id: string,
    userId: string,
    delta: number,
    updatedAt: number
  ): Promise<{ acquired: boolean; pool: StoredProviderQuotaPool | null }> {
    return this.database.transaction(async client => {
      const existingResult = await client.query<NumericRow>(
        'SELECT * FROM provider_quota_pools WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [id, userId]
      );
      if (!existingResult.rows[0]) return { acquired: false, pool: null };
      const existing = providerQuotaPool(existingResult.rows[0]);

      if (
        delta > 0 &&
        existing.concurrency_limit !== null &&
        existing.concurrency_active + delta > existing.concurrency_limit
      ) {
        return { acquired: false, pool: existing };
      }

      const nextActive = Math.max(0, existing.concurrency_active + delta);
      await client.query(
        `UPDATE provider_quota_pools
            SET concurrency_active = $1, updated_at = $2
          WHERE id = $3 AND user_id = $4`,
        [nextActive, updatedAt, id, userId]
      );
      return {
        acquired: true,
        pool: {
          ...existing,
          concurrency_active: nextActive,
          updated_at: updatedAt,
        },
      };
    });
  }

  async delete(id: string, userId: string): Promise<boolean> {
    return (
      rowCount(
        (
          await this.database.query(
            'DELETE FROM provider_quota_pools WHERE id = $1 AND user_id = $2',
            [id, userId]
          )
        ).rowCount
      ) > 0
    );
  }

  async deleteByAccount(accountId: string, userId: string): Promise<number> {
    return rowCount(
      (
        await this.database.query(
          'DELETE FROM provider_quota_pools WHERE account_id = $1 AND user_id = $2',
          [accountId, userId]
        )
      ).rowCount
    );
  }

  async deleteByUser(userId: string): Promise<number> {
    return rowCount(
      (
        await this.database.query(
          'DELETE FROM provider_quota_pools WHERE user_id = $1',
          [userId]
        )
      ).rowCount
    );
  }

  async deleteByPlugin(pluginId: string): Promise<number> {
    return rowCount(
      (
        await this.database.query(
          'DELETE FROM provider_quota_pools WHERE plugin_id = $1',
          [pluginId]
        )
      ).rowCount
    );
  }
}

class PostgresProviderModelDeploymentRepository implements ProviderModelDeploymentRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async listByUser(
    userId: string,
    pluginId?: string
  ): Promise<StoredProviderModelDeployment[]> {
    const result = pluginId
      ? await this.database.query<NumericRow>(
          `SELECT * FROM provider_model_deployments
            WHERE user_id = $1 AND plugin_id = $2
            ORDER BY account_id ASC, model_id ASC`,
          [userId, pluginId]
        )
      : await this.database.query<NumericRow>(
          `SELECT * FROM provider_model_deployments
            WHERE user_id = $1
            ORDER BY plugin_id ASC, account_id ASC, model_id ASC`,
          [userId]
        );
    return result.rows.map(providerModelDeployment);
  }

  async listByAccount(
    accountId: string,
    userId: string
  ): Promise<StoredProviderModelDeployment[]> {
    const result = await this.database.query<NumericRow>(
      `SELECT * FROM provider_model_deployments
        WHERE account_id = $1 AND user_id = $2
        ORDER BY model_id ASC`,
      [accountId, userId]
    );
    return result.rows.map(providerModelDeployment);
  }

  async findById(
    id: string,
    userId: string
  ): Promise<StoredProviderModelDeployment | null> {
    const result = await this.database.query<NumericRow>(
      'SELECT * FROM provider_model_deployments WHERE id = $1 AND user_id = $2',
      [id, userId]
    );
    return result.rows[0] ? providerModelDeployment(result.rows[0]) : null;
  }

  async findByCanonicalId(
    canonicalId: string,
    userId: string
  ): Promise<StoredProviderModelDeployment | null> {
    const result = await this.database.query<NumericRow>(
      `SELECT * FROM provider_model_deployments
        WHERE canonical_id = $1 AND user_id = $2`,
      [canonicalId, userId]
    );
    return result.rows[0] ? providerModelDeployment(result.rows[0]) : null;
  }

  async upsert(record: StoredProviderModelDeployment): Promise<void> {
    await this.database.query(
      `INSERT INTO provider_model_deployments
         (id, user_id, plugin_id, account_id, model_id, canonical_id,
          display_name, capabilities_json, reasoning_profiles_json,
          quota_pool_id, context_length, enabled, source, created_at,
          updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
               $14, $15)
       ON CONFLICT (account_id, model_id) DO UPDATE SET
         canonical_id = EXCLUDED.canonical_id,
         display_name = EXCLUDED.display_name,
         capabilities_json = EXCLUDED.capabilities_json,
         reasoning_profiles_json = EXCLUDED.reasoning_profiles_json,
         quota_pool_id = EXCLUDED.quota_pool_id,
         context_length = EXCLUDED.context_length,
         enabled = EXCLUDED.enabled,
         source = EXCLUDED.source,
         updated_at = EXCLUDED.updated_at`,
      [
        record.id,
        record.user_id,
        record.plugin_id,
        record.account_id,
        record.model_id,
        record.canonical_id,
        record.display_name,
        record.capabilities_json,
        record.reasoning_profiles_json,
        record.quota_pool_id,
        record.context_length,
        record.enabled,
        record.source,
        record.created_at,
        record.updated_at,
      ]
    );
  }

  async replaceForAccount(
    accountId: string,
    userId: string,
    records: readonly StoredProviderModelDeployment[]
  ): Promise<void> {
    await this.database.transaction(async client => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`libre:provider-deployments:${userId}:${accountId}`]
      );
      await client.query(
        `DELETE FROM provider_model_deployments
          WHERE account_id = $1 AND user_id = $2`,
        [accountId, userId]
      );
      for (const record of records) {
        if (record.account_id !== accountId || record.user_id !== userId) {
          throw new Error('Provider model deployment scope mismatch');
        }
        await client.query(
          `INSERT INTO provider_model_deployments
             (id, user_id, plugin_id, account_id, model_id, canonical_id,
              display_name, capabilities_json, reasoning_profiles_json,
              quota_pool_id, context_length, enabled, source, created_at,
              updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                   $14, $15)`,
          [
            record.id,
            record.user_id,
            record.plugin_id,
            record.account_id,
            record.model_id,
            record.canonical_id,
            record.display_name,
            record.capabilities_json,
            record.reasoning_profiles_json,
            record.quota_pool_id,
            record.context_length,
            record.enabled,
            record.source,
            record.created_at,
            record.updated_at,
          ]
        );
      }
    });
  }

  async delete(id: string, userId: string): Promise<boolean> {
    return (
      rowCount(
        (
          await this.database.query(
            'DELETE FROM provider_model_deployments WHERE id = $1 AND user_id = $2',
            [id, userId]
          )
        ).rowCount
      ) > 0
    );
  }

  async deleteByAccount(accountId: string, userId: string): Promise<number> {
    return rowCount(
      (
        await this.database.query(
          `DELETE FROM provider_model_deployments
            WHERE account_id = $1 AND user_id = $2`,
          [accountId, userId]
        )
      ).rowCount
    );
  }

  async deleteByUser(userId: string): Promise<number> {
    return rowCount(
      (
        await this.database.query(
          'DELETE FROM provider_model_deployments WHERE user_id = $1',
          [userId]
        )
      ).rowCount
    );
  }

  async deleteByPlugin(pluginId: string): Promise<number> {
    return rowCount(
      (
        await this.database.query(
          'DELETE FROM provider_model_deployments WHERE plugin_id = $1',
          [pluginId]
        )
      ).rowCount
    );
  }
}

class PostgresDocumentReviewRepository implements DocumentReviewRepository {
  constructor(private readonly database: PostgresDatabase) {}

  async listRevisions(fileId: string): Promise<StoredDocumentRevision[]> {
    const result = await this.database.query<NumericRow>(
      `SELECT * FROM document_revisions
        WHERE file_id = $1
        ORDER BY revision_number ASC, created_at ASC`,
      [fileId]
    );
    return result.rows.map(documentRevision);
  }

  async getRevisionById(
    revisionId: string
  ): Promise<StoredDocumentRevision | null> {
    const result = await this.database.query<NumericRow>(
      'SELECT * FROM document_revisions WHERE id = $1',
      [revisionId]
    );
    return result.rows[0] ? documentRevision(result.rows[0]) : null;
  }

  async getLatestRevision(
    fileId: string
  ): Promise<StoredDocumentRevision | null> {
    const result = await this.database.query<NumericRow>(
      `SELECT * FROM document_revisions
        WHERE file_id = $1
        ORDER BY revision_number DESC, created_at DESC
        LIMIT 1`,
      [fileId]
    );
    return result.rows[0] ? documentRevision(result.rows[0]) : null;
  }

  async insertRevision(record: StoredDocumentRevision): Promise<void> {
    await this.database.query(
      `INSERT INTO document_revisions (
         id, file_id, source_kind, owner_user_id, revision_number,
         parent_revision_id, blob_id, mime_type, filename, size_bytes,
         sha256, created_by_user_id, created_by_kind, summary,
         diff_json, preview_meta_json, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      [
        record.id,
        record.file_id,
        record.source_kind,
        record.owner_user_id,
        record.revision_number,
        record.parent_revision_id,
        record.blob_id,
        record.mime_type,
        record.filename,
        record.size_bytes,
        record.sha256,
        record.created_by_user_id,
        record.created_by_kind,
        record.summary,
        record.diff_json,
        record.preview_meta_json,
        record.created_at,
      ]
    );
  }

  async getLock(fileId: string): Promise<StoredDocumentLock | null> {
    const result = await this.database.query<NumericRow>(
      'SELECT * FROM document_locks WHERE file_id = $1',
      [fileId]
    );
    return result.rows[0] ? documentLock(result.rows[0]) : null;
  }

  async upsertLock(record: StoredDocumentLock): Promise<void> {
    await this.database.query(
      `INSERT INTO document_locks (
         file_id, owner_user_id, locked_by_user_id, reason, locked_at, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT(file_id) DO UPDATE SET
         owner_user_id = EXCLUDED.owner_user_id,
         locked_by_user_id = EXCLUDED.locked_by_user_id,
         reason = EXCLUDED.reason,
         locked_at = EXCLUDED.locked_at,
         expires_at = EXCLUDED.expires_at`,
      [
        record.file_id,
        record.owner_user_id,
        record.locked_by_user_id,
        record.reason,
        record.locked_at,
        record.expires_at,
      ]
    );
  }

  async releaseLock(fileId: string): Promise<boolean> {
    return (
      rowCount(
        (
          await this.database.query(
            'DELETE FROM document_locks WHERE file_id = $1',
            [fileId]
          )
        ).rowCount
      ) > 0
    );
  }

  async listThreads(
    fileId: string,
    options?: { includeResolved?: boolean }
  ): Promise<StoredDocumentCommentThread[]> {
    const result = options?.includeResolved
      ? await this.database.query<NumericRow>(
          `SELECT * FROM document_comment_threads
            WHERE file_id = $1
            ORDER BY created_at DESC`,
          [fileId]
        )
      : await this.database.query<NumericRow>(
          `SELECT * FROM document_comment_threads
            WHERE file_id = $1 AND status != 'resolved'
            ORDER BY created_at DESC`,
          [fileId]
        );
    return result.rows.map(documentCommentThread);
  }

  async getThreadById(
    threadId: string
  ): Promise<StoredDocumentCommentThread | null> {
    const result = await this.database.query<NumericRow>(
      'SELECT * FROM document_comment_threads WHERE id = $1',
      [threadId]
    );
    return result.rows[0] ? documentCommentThread(result.rows[0]) : null;
  }

  async insertThread(record: StoredDocumentCommentThread): Promise<void> {
    await this.database.query(
      `INSERT INTO document_comment_threads (
         id, file_id, owner_user_id, revision_id, current_revision_id,
         anchor_kind, anchor_json, anchor_status, conflict_detail,
         edit_intent, status, created_by_user_id, resolved_by_user_id,
         resolved_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [
        record.id,
        record.file_id,
        record.owner_user_id,
        record.revision_id,
        record.current_revision_id,
        record.anchor_kind,
        record.anchor_json,
        record.anchor_status,
        record.conflict_detail,
        record.edit_intent,
        record.status,
        record.created_by_user_id,
        record.resolved_by_user_id,
        record.resolved_at,
        record.created_at,
        record.updated_at,
      ]
    );
  }

  async updateThread(
    threadId: string,
    patch: Partial<
      Omit<StoredDocumentCommentThread, 'id' | 'file_id' | 'created_at'>
    >
  ): Promise<StoredDocumentCommentThread | null> {
    const existing = await this.getThreadById(threadId);
    if (!existing) return null;
    const next: StoredDocumentCommentThread = {
      ...existing,
      ...patch,
      updated_at: patch.updated_at ?? Date.now(),
    };
    await this.database.query(
      `UPDATE document_comment_threads SET
         current_revision_id = $1,
         anchor_kind = $2,
         anchor_json = $3,
         anchor_status = $4,
         conflict_detail = $5,
         edit_intent = $6,
         status = $7,
         resolved_by_user_id = $8,
         resolved_at = $9,
         updated_at = $10
       WHERE id = $11`,
      [
        next.current_revision_id,
        next.anchor_kind,
        next.anchor_json,
        next.anchor_status,
        next.conflict_detail,
        next.edit_intent,
        next.status,
        next.resolved_by_user_id,
        next.resolved_at,
        next.updated_at,
        threadId,
      ]
    );
    return next;
  }

  async listMessages(
    threadId: string
  ): Promise<StoredDocumentCommentMessage[]> {
    const result = await this.database.query<NumericRow>(
      `SELECT * FROM document_comment_messages
        WHERE thread_id = $1
        ORDER BY created_at ASC`,
      [threadId]
    );
    return result.rows.map(documentCommentMessage);
  }

  async listMessagesForFile(
    fileId: string,
    includeResolved = false
  ): Promise<StoredDocumentCommentMessage[]> {
    const result = includeResolved
      ? await this.database.query<NumericRow>(
          `SELECT m.* FROM document_comment_messages m
            INNER JOIN document_comment_threads t ON m.thread_id = t.id
            WHERE t.file_id = $1
            ORDER BY m.created_at ASC`,
          [fileId]
        )
      : await this.database.query<NumericRow>(
          `SELECT m.* FROM document_comment_messages m
            INNER JOIN document_comment_threads t ON m.thread_id = t.id
            WHERE t.file_id = $1 AND t.status != 'resolved'
            ORDER BY m.created_at ASC`,
          [fileId]
        );
    return result.rows.map(documentCommentMessage);
  }

  async insertMessage(record: StoredDocumentCommentMessage): Promise<void> {
    await this.database.query(
      `INSERT INTO document_comment_messages (
         id, thread_id, author_user_id, author_kind, body,
         mentions_ai, target_revision_id, diff_json, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        record.id,
        record.thread_id,
        record.author_user_id,
        record.author_kind,
        record.body,
        record.mentions_ai,
        record.target_revision_id,
        record.diff_json,
        record.created_at,
      ]
    );
  }
}

export const createPostgresExtensionRepositories = (
  database: PostgresDatabase
): ExtensionRepositories => ({
  pluginDefinitions: new PostgresPluginDefinitionRepository(database),
  pluginCredentials: new PostgresPluginCredentialRepository(database),
  pluginVariables: new PostgresPluginVariableRepository(database),
  pluginActivations: new PostgresPluginActivationRepository(database),
  pluginApprovals: new PostgresPluginApprovalRepository(database),
  pluginDiscovery: new PostgresPluginDiscoveryRepository(database),
  pluginUsage: new PostgresPluginUsageRepository(database),
  voiceProfiles: new PostgresVoiceProfileRepository(database),
  providerAccounts: new PostgresProviderAccountRepository(database),
  providerQuotaPools: new PostgresProviderQuotaPoolRepository(database),
  providerModelDeployments: new PostgresProviderModelDeploymentRepository(
    database
  ),
  documentReview: new PostgresDocumentReviewRepository(database),
});

export const createPostgresTransactionalExtensionRepositories = (
  client: PoolClient
): ExtensionRepositories => {
  const database = {
    query: client.query.bind(client),
    transaction: async <T>(operation: (nested: PoolClient) => Promise<T>) =>
      operation(client),
  } as unknown as PostgresDatabase;
  return createPostgresExtensionRepositories(database);
};
