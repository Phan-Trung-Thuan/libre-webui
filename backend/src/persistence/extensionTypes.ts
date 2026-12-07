/*
 * Libre WebUI
 * Copyright (C) 2025 Kroonen AI, Inc.
 * Licensed under the Apache License, Version 2.0 (the "License");
 */

export type PluginCapability =
  'chat' | 'embedding' | 'image' | 'stt' | 'tts' | 'audio' | 'video';
export type PluginUsageStatus = 'success' | 'error' | 'cancelled';
export type PluginMediaCapability = 'image' | 'stt' | 'tts' | 'audio' | 'video';

export interface StoredPluginCredential {
  id: string;
  user_id: string;
  plugin_id: string;
  api_key: string;
  routing_auth_fingerprint: string | null;
  created_at: number;
  updated_at: number;
}

export interface PluginCredentialRepository {
  find(
    pluginId: string,
    userId: string
  ): Promise<StoredPluginCredential | null>;
  bindLegacy(id: string, fingerprint: string): Promise<boolean>;
  /** Replace one binding with another; false when it already changed. */
  rebind(id: string, from: string, to: string): Promise<boolean>;
  listByUser(userId: string): Promise<StoredPluginCredential[]>;
  upsert(record: StoredPluginCredential): Promise<void>;
  delete(pluginId: string, userId: string): Promise<boolean>;
  deleteByUser(userId: string): Promise<number>;
  deleteByPlugin(pluginId: string): Promise<number>;
}

export interface StoredPluginVariable {
  id: string;
  user_id: string;
  plugin_id: string;
  variable_name: string;
  variable_value: string;
  is_encrypted: number;
  created_at: number;
  updated_at: number;
}

export interface PluginVariableMutation {
  unsetNames: readonly string[];
  upserts: readonly StoredPluginVariable[];
}

export interface PluginVariableRepository {
  list(pluginId: string, userId: string): Promise<StoredPluginVariable[]>;
  apply(
    pluginId: string,
    userId: string,
    mutation: PluginVariableMutation
  ): Promise<void>;
  delete(pluginId: string, userId?: string): Promise<number>;
  deleteByUser(userId: string): Promise<number>;
}

export interface PluginActivationRepository {
  listUserIds(): Promise<string[]>;
  list(userId: string): Promise<string[]>;
  activate(
    pluginId: string,
    userId: string,
    activatedAt: number
  ): Promise<void>;
  deactivate(pluginId: string | undefined, userId: string): Promise<number>;
  deleteByPlugin(pluginId: string): Promise<number>;
  migrateLegacy(
    activations: ReadonlyMap<string, readonly string[]>,
    migratedAt: number,
    markerKey: string
  ): Promise<boolean>;
}

export interface StoredPluginApproval {
  plugin_id: string;
  definition_fingerprint: string;
  source_path: string;
  approved_by_user_id: string;
  approved_at: number;
}

export interface PluginApprovalRepository {
  find(pluginId: string): Promise<StoredPluginApproval | null>;
  upsert(approval: StoredPluginApproval): Promise<void>;
  delete(pluginId: string): Promise<boolean>;
  revokeConsent(pluginId: string): Promise<void>;
}

/**
 * Canonical custom plugin definition stored in the selected database. Bundled
 * definitions are release assets and intentionally never copied into this
 * table. An unapproved row remains a durable quarantine shadow for the same
 * bundled ID instead of silently falling back to a different provider route.
 */
export interface StoredPluginDefinition {
  plugin_id: string;
  definition_json: string;
  definition_fingerprint: string;
  approved_by_user_id: string | null;
  approved_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface PluginDefinitionRepository {
  list(): Promise<StoredPluginDefinition[]>;
  find(pluginId: string): Promise<StoredPluginDefinition | null>;
  /** Replace a definition and atomically revoke its previous runtime consent. */
  replaceApproved(definition: StoredPluginDefinition): Promise<void>;
  /** Delete a custom definition and every plugin-scoped mutable record. */
  deleteWithState(pluginId: string): Promise<boolean>;
}

export interface StoredDiscoveredModels {
  user_id: string;
  plugin_id: string;
  models_json: string;
  updated_at: number;
}

export interface StoredDiscoveredCapabilityModels extends StoredDiscoveredModels {
  capability: PluginMediaCapability;
}

export interface PluginDiscoveryRepository {
  get(pluginId: string, userId: string): Promise<StoredDiscoveredModels | null>;
  upsert(record: StoredDiscoveredModels): Promise<void>;
  getCapability(
    pluginId: string,
    capability: PluginMediaCapability,
    userId: string
  ): Promise<StoredDiscoveredCapabilityModels | null>;
  upsertCapability(record: StoredDiscoveredCapabilityModels): Promise<void>;
  delete(pluginId: string, userId?: string): Promise<void>;
}

export interface StoredPluginUsageEvent {
  id: string;
  user_id: string;
  plugin_id: string;
  plugin_name: string;
  capability: PluginCapability;
  model: string;
  account_id?: string | null;
  status: PluginUsageStatus;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  input_units: number;
  output_units: number;
  unit_kind: string | null;
  duration_ms: number;
  created_at: number;
}

export interface PluginUsageAggregate {
  calls: number;
  successful_calls: number;
  failed_calls: number;
  cancelled_calls: number;
  metered_calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  reported_tokens: number;
  average_latency_ms: number;
  unique_users: number;
}

export interface PluginUsageRepository {
  recordAndPrune(
    event: StoredPluginUsageEvent,
    retainFrom: number
  ): Promise<void>;
  totals(from: number, to: number): Promise<PluginUsageAggregate>;
  series(
    from: number,
    to: number,
    bucketMs: number
  ): Promise<Array<Record<string, unknown>>>;
  /** Top names and an optional exact focus, with remaining traffic under null. */
  modelSeries(
    from: number,
    to: number,
    bucketMs: number,
    maximumModels: number,
    focusedModel?: string
  ): Promise<Array<Record<string, unknown>>>;
  plugins(from: number, to: number): Promise<Array<Record<string, unknown>>>;
  models(from: number, to: number): Promise<Array<Record<string, unknown>>>;
  /** All reserved agent totals (model=null) plus their top 20 models each. */
  agentUsage(
    from: number,
    to: number,
    agentIds: readonly string[]
  ): Promise<Array<Record<string, unknown>>>;
  heatmap(
    from: number,
    to: number,
    bucketMs: number
  ): Promise<Array<Record<string, unknown>>>;
  capabilities(
    from: number,
    to: number
  ): Promise<Array<Record<string, unknown>>>;
  /** Raw events for cost attribution, oldest first, bounded by `maximum`. */
  listSince(from: number, maximum: number): Promise<StoredPluginUsageEvent[]>;
}

export interface StoredVoiceProfile {
  id: string;
  user_id: string;
  name: Buffer;
  plugin_id: string;
  model: string;
  routing_fingerprint: string;
  reference_audio: Buffer;
  reference_text: Buffer | null;
  audio_mime_type: string;
  audio_format: 'wav' | 'mp3' | 'flac' | 'ogg' | 'm4a';
  audio_size: number;
  consent_confirmed_at: number;
  /** Optional consent expiry; a profile past this moment cannot be used. */
  consent_expires_at: number | null;
  /** Consent withdrawal moment; kept as a receipt rather than deleted. */
  revoked_at: number | null;
  /** How many times the reference audio was sent to the provider. */
  transfer_count: number;
  last_transfer_at: number | null;
  created_at: number;
  updated_at: number;
  name_lookup: string;
}

export interface VoiceProfileCreateLimits {
  maximumProfiles: number;
  maximumTotalAudioBytes: number;
  additionalAudioBytes: number;
}

export interface VoiceProfileRepository {
  list(
    userId: string,
    filters: { pluginId?: string; model?: string },
    maximum: number
  ): Promise<StoredVoiceProfile[]>;
  find(id: string, userId: string): Promise<StoredVoiceProfile | null>;
  insertWithLimits(
    profile: StoredVoiceProfile,
    limits: VoiceProfileCreateLimits
  ): Promise<void>;
  delete(id: string, userId: string): Promise<boolean>;
  /** Withdraw consent, keeping the row as a receipt. False when already revoked or missing. */
  revoke(id: string, userId: string, revokedAt: number): Promise<boolean>;
  /** Count one provider transfer of the reference audio. */
  recordTransfer(
    id: string,
    userId: string,
    transferredAt: number
  ): Promise<boolean>;
}

export class VoiceProfileLimitError extends Error {
  constructor(readonly kind: 'count' | 'bytes' | 'duplicate') {
    super(`Voice profile ${kind} limit failed`);
    this.name = 'VoiceProfileLimitError';
  }
}

export interface StoredProviderAccount {
  id: string;
  user_id: string;
  plugin_id: string;
  display_name: string;
  auth_type: 'api_key' | 'oauth' | 'device_login' | 'local_cli' | 'gateway';
  billing_kind: 'api_usage' | 'cli_subscription' | 'local' | 'gateway';
  plan_name: string | null;
  status:
    'active' | 'disabled' | 'expired' | 'revoked' | 'rate_limited' | 'error';
  is_default: number;
  encrypted_secret: string | null;
  routing_auth_fingerprint: string | null;
  token_expires_at: number | null;
  last_checked_at: number | null;
  last_check_status: string | null;
  last_check_message: string | null;
  last_error_at: number | null;
  revoked_at: number | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface StoredProviderQuotaPool {
  id: string;
  account_id: string;
  user_id: string;
  plugin_id: string;
  pool_key: string;
  display_name: string;
  scope_kind: 'account' | 'shared_models' | 'model' | 'reasoning_profile';
  unit: 'requests' | 'tokens' | 'compute_units' | 'credits';
  source_kind: 'measured' | 'estimated' | 'unknown';
  concurrency_limit: number | null;
  concurrency_active: number;
  status: 'available' | 'near_limit' | 'exhausted' | 'restricted' | 'unknown';
  windows_json: string;
  restriction_note: string | null;
  created_at: number;
  updated_at: number;
}

export interface StoredProviderModelDeployment {
  id: string;
  user_id: string;
  plugin_id: string;
  account_id: string;
  model_id: string;
  canonical_id: string;
  display_name: string;
  capabilities_json: string;
  reasoning_profiles_json: string;
  quota_pool_id: string | null;
  context_length: number | null;
  enabled: number;
  source: 'discovered' | 'manifest' | 'manual';
  created_at: number;
  updated_at: number;
}

export interface ProviderAccountRepository {
  listByUser(
    userId: string,
    pluginId?: string
  ): Promise<StoredProviderAccount[]>;
  listByPlugin(pluginId: string): Promise<StoredProviderAccount[]>;
  findById(id: string, userId: string): Promise<StoredProviderAccount | null>;
  findDefault(
    userId: string,
    pluginId: string
  ): Promise<StoredProviderAccount | null>;
  listExpiring(beforeTimestamp: number): Promise<StoredProviderAccount[]>;
  insert(record: StoredProviderAccount): Promise<void>;
  update(
    id: string,
    userId: string,
    patch: Partial<Omit<StoredProviderAccount, 'id' | 'user_id' | 'created_at'>>
  ): Promise<StoredProviderAccount | null>;
  setDefaultAtomic(
    id: string,
    userId: string,
    pluginId: string,
    updatedAt: number
  ): Promise<boolean>;
  revoke(id: string, userId: string, revokedAt: number): Promise<boolean>;
  delete(id: string, userId: string): Promise<boolean>;
  deleteByUser(userId: string): Promise<number>;
  deleteByPlugin(pluginId: string): Promise<number>;
}

export interface ProviderQuotaPoolRepository {
  listByUser(
    userId: string,
    pluginId?: string
  ): Promise<StoredProviderQuotaPool[]>;
  listByAccount(
    accountId: string,
    userId: string
  ): Promise<StoredProviderQuotaPool[]>;
  findById(id: string, userId: string): Promise<StoredProviderQuotaPool | null>;
  findByKey(
    accountId: string,
    poolKey: string,
    userId: string
  ): Promise<StoredProviderQuotaPool | null>;
  upsert(record: StoredProviderQuotaPool): Promise<void>;
  adjustConcurrency(
    id: string,
    userId: string,
    delta: number,
    updatedAt: number
  ): Promise<{ acquired: boolean; pool: StoredProviderQuotaPool | null }>;
  delete(id: string, userId: string): Promise<boolean>;
  deleteByAccount(accountId: string, userId: string): Promise<number>;
  deleteByUser(userId: string): Promise<number>;
  deleteByPlugin(pluginId: string): Promise<number>;
}

export interface ProviderModelDeploymentRepository {
  listByUser(
    userId: string,
    pluginId?: string
  ): Promise<StoredProviderModelDeployment[]>;
  listByAccount(
    accountId: string,
    userId: string
  ): Promise<StoredProviderModelDeployment[]>;
  findById(
    id: string,
    userId: string
  ): Promise<StoredProviderModelDeployment | null>;
  findByCanonicalId(
    canonicalId: string,
    userId: string
  ): Promise<StoredProviderModelDeployment | null>;
  upsert(record: StoredProviderModelDeployment): Promise<void>;
  replaceForAccount(
    accountId: string,
    userId: string,
    records: readonly StoredProviderModelDeployment[]
  ): Promise<void>;
  delete(id: string, userId: string): Promise<boolean>;
  deleteByAccount(accountId: string, userId: string): Promise<number>;
  deleteByUser(userId: string): Promise<number>;
  deleteByPlugin(pluginId: string): Promise<number>;
}

export interface StoredDocumentRevision {
  id: string;
  file_id: string;
  source_kind: 'document' | 'work' | 'artifact' | 'storage';
  owner_user_id: string;
  revision_number: number;
  parent_revision_id: string | null;
  blob_id: string | null;
  mime_type: string;
  filename: string;
  size_bytes: number;
  sha256: string;
  created_by_user_id: string | null;
  created_by_kind: 'user' | 'ai' | 'system' | 'restore';
  summary: string | null;
  diff_json: string | null;
  preview_meta_json: string | null;
  created_at: number;
}

export interface StoredDocumentLock {
  file_id: string;
  owner_user_id: string;
  locked_by_user_id: string;
  reason: string | null;
  locked_at: number;
  expires_at: number | null;
}

export interface StoredDocumentCommentThread {
  id: string;
  file_id: string;
  owner_user_id: string;
  revision_id: string;
  current_revision_id: string;
  anchor_kind: string;
  anchor_json: string;
  anchor_status: 'attached' | 'reanchored' | 'conflict';
  conflict_detail: string | null;
  edit_intent: 'annotate' | 'edit_content';
  status: 'open' | 'ai_processing' | 'pending_review' | 'resolved';
  created_by_user_id: string;
  resolved_by_user_id: string | null;
  resolved_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface StoredDocumentCommentMessage {
  id: string;
  thread_id: string;
  author_user_id: string | null;
  author_kind: 'user' | 'ai' | 'system';
  body: string;
  mentions_ai: number;
  target_revision_id: string | null;
  diff_json: string | null;
  created_at: number;
}

export interface DocumentReviewRepository {
  listRevisions(fileId: string): Promise<StoredDocumentRevision[]>;
  getRevisionById(revisionId: string): Promise<StoredDocumentRevision | null>;
  getLatestRevision(fileId: string): Promise<StoredDocumentRevision | null>;
  insertRevision(record: StoredDocumentRevision): Promise<void>;
  getLock(fileId: string): Promise<StoredDocumentLock | null>;
  upsertLock(record: StoredDocumentLock): Promise<void>;
  releaseLock(fileId: string): Promise<boolean>;
  listThreads(
    fileId: string,
    options?: { includeResolved?: boolean }
  ): Promise<StoredDocumentCommentThread[]>;
  getThreadById(threadId: string): Promise<StoredDocumentCommentThread | null>;
  insertThread(record: StoredDocumentCommentThread): Promise<void>;
  updateThread(
    threadId: string,
    patch: Partial<
      Omit<StoredDocumentCommentThread, 'id' | 'file_id' | 'created_at'>
    >
  ): Promise<StoredDocumentCommentThread | null>;
  listMessages(threadId: string): Promise<StoredDocumentCommentMessage[]>;
  listMessagesForFile(
    fileId: string,
    includeResolved?: boolean
  ): Promise<StoredDocumentCommentMessage[]>;
  insertMessage(record: StoredDocumentCommentMessage): Promise<void>;
}

export interface ExtensionRepositories {
  pluginDefinitions: PluginDefinitionRepository;
  pluginCredentials: PluginCredentialRepository;
  pluginVariables: PluginVariableRepository;
  pluginActivations: PluginActivationRepository;
  pluginApprovals: PluginApprovalRepository;
  pluginDiscovery: PluginDiscoveryRepository;
  pluginUsage: PluginUsageRepository;
  voiceProfiles: VoiceProfileRepository;
  providerAccounts: ProviderAccountRepository;
  providerQuotaPools: ProviderQuotaPoolRepository;
  providerModelDeployments: ProviderModelDeploymentRepository;
  documentReview: DocumentReviewRepository;
}
