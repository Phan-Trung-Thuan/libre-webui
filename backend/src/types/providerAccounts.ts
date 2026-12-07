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

export type ProviderAccountAuthType =
  'api_key' | 'oauth' | 'device_login' | 'local_cli' | 'gateway';

export type ProviderAccountBillingKind =
  'api_usage' | 'cli_subscription' | 'local' | 'gateway';

export type ProviderAccountStatus =
  'active' | 'disabled' | 'expired' | 'revoked' | 'rate_limited' | 'error';

export type ProviderAccountCheckStatus =
  | 'ok'
  | 'auth_error'
  | 'network_error'
  | 'quota_limited'
  | 'expired'
  | 'revoked';

export type QuotaUnit = 'requests' | 'tokens' | 'compute_units' | 'credits';
export type QuotaWindowType = 'rolling' | 'fixed';
export type QuotaSourceKind = 'measured' | 'estimated' | 'unknown';
export type QuotaPoolScopeKind =
  'account' | 'shared_models' | 'model' | 'reasoning_profile';
export type QuotaPoolStatus =
  'available' | 'near_limit' | 'exhausted' | 'restricted' | 'unknown';

export type ReasoningProfileEffort =
  'default' | 'none' | 'low' | 'medium' | 'high' | 'xhigh';

export interface QuotaWindow {
  windowId: string;
  label: string;
  windowType: QuotaWindowType;
  windowDurationMs: number | null;
  unit: QuotaUnit;
  limit: number | null;
  used: number | null;
  remaining: number | null;
  resetAt: number | null;
  source: QuotaSourceKind;
  updatedAt: number;
}

export interface ReasoningProfileBinding {
  id: string;
  label: string;
  effort: ReasoningProfileEffort;
  quotaPoolId: string | null;
}

export interface ProviderAccountMetadata {
  maskedHint?: string | null;
  externalAccountId?: string | null;
  providerIdentityId?: string | null;
  providerEmail?: string | null;
  providerSubject?: string | null;
  oauthTokenUrl?: string | null;
  oauthClientId?: string | null;
  oauthTokenEndpoint?: string | null;
  oauthRegion?: 'mainland-cn' | 'global' | null;
  oauthHost?: string | null;
  apiBaseUrl?: string | null;
  githubDomain?: string | null;
  copilotApiEndpoint?: string | null;
  deviceId?: string | null;
  cliProfile?: string | null;
  organizationName?: string | null;
  rateLimitTier?: string | null;
  codebuddyDomain?: string | null;
  enterpriseId?: string | null;
  gatewayLabel?: string | null;
}

export interface CodexCliActiveAccountInfo {
  externalAccountId?: string | null;
  email?: string | null;
  displayName?: string | null;
  planName?: string | null;
  expiresAtMs?: number | null;
}

export type OAuthFlowType =
  'pkce_loopback' | 'device_code' | 'cli_paste' | 'local_import' | 'none';

export type OAuthInteractiveProviderId =
  | 'codex-chatgpt'
  | 'github-copilot'
  | 'xai-oauth'
  | 'kimi-oauth'
  | 'claude-oauth'
  | 'antigravity-oauth'
  | 'deepseek-oauth'
  | 'gemini-oauth'
  | 'qoder-oauth'
  | 'codebuddy-oauth'
  | 'workbuddy-account';

export type CliInstallJobStatus = 'running' | 'completed' | 'failed';
export type CliInstallJobStage =
  | 'starting'
  | 'fetching_manifest'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'completed'
  | 'failed';

export interface CliInstallJobView {
  jobId: string;
  pluginId: string;
  cliName: string;
  status: CliInstallJobStatus;
  stage: CliInstallJobStage;
  progressPercent?: number | null;
  version?: string | null;
  binaryPath?: string | null;
  error?: string | null;
  startedAt: number;
  updatedAt: number;
  completedAt?: number | null;
}

export interface ProviderAuthCapabilities {
  pluginId: string;
  supportedAuthTypes: ProviderAccountAuthType[];
  defaultBillingKind: ProviderAccountBillingKind;
  oauthFlowType: OAuthFlowType;
  oauthRegions?: Array<'mainland-cn' | 'global'>;
  interactiveOAuth: {
    supported: boolean;
    provider: OAuthInteractiveProviderId | null;
    mode: 'pkce_loopback' | 'device_code' | 'cli_paste' | 'local_import' | null;
    canImportLocal?: boolean;
    cliDetected?: boolean;
    cliName?: string | null;
    supportsCodePaste?: boolean;
    installable?: boolean;
    canInstallCli?: boolean;
    installJob?: CliInstallJobView | null;
    reason?: string | null;
  };
  codexCliSession: {
    supported: boolean;
    available: boolean;
    permitted: boolean;
    activeAccount: CodexCliActiveAccountInfo | null;
  };
}

export type CodexOAuthLoginSessionStatus =
  'pending' | 'completed' | 'cancelled' | 'failed' | 'expired';

export interface CodexOAuthLoginSessionView {
  sessionId: string;
  pluginId: string;
  status: CodexOAuthLoginSessionStatus;
  flowType?: 'pkce_loopback' | 'device_code' | 'cli_paste' | 'local_import';
  authorizeUrl?: string;
  redirectUri?: string;
  userCode?: string | null;
  verificationUri?: string | null;
  verificationUriComplete?: string | null;
  pollIntervalSeconds?: number;
  region?: 'mainland-cn' | 'global' | null;
  acceptsPaste?: boolean;
  pastePlaceholder?: string | null;
  browserOpened?: boolean;
  expiresAt: number;
  action?: 'created' | 'updated';
  account?: ProviderAccountView;
  error?: string | null;
}

export type OAuthLoginSessionView = CodexOAuthLoginSessionView;

export interface ProviderAccountView {
  id: string;
  userId: string;
  pluginId: string;
  displayName: string;
  authType: ProviderAccountAuthType;
  billingKind: ProviderAccountBillingKind;
  planName: string | null;
  status: ProviderAccountStatus;
  isDefault: boolean;
  hasSecret: boolean;
  maskedHint: string | null;
  tokenExpiresAt: number | null;
  lastCheckedAt: number | null;
  lastCheckStatus: ProviderAccountCheckStatus | null;
  lastCheckMessage: string | null;
  lastErrorAt: number | null;
  revokedAt: number | null;
  metadata: ProviderAccountMetadata;
  createdAt: number;
  updatedAt: number;
}

export interface ProviderQuotaPoolView {
  id: string;
  accountId: string;
  userId: string;
  pluginId: string;
  poolKey: string;
  displayName: string;
  scopeKind: QuotaPoolScopeKind;
  unit: QuotaUnit;
  sourceKind: QuotaSourceKind;
  concurrencyLimit: number | null;
  concurrencyActive: number;
  status: QuotaPoolStatus;
  windows: QuotaWindow[];
  restrictionNote: string | null;
  attachedDeploymentCount: number;
  attachedDeploymentIds: string[];
  attachedReasoningProfileCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface ProviderModelDeploymentView {
  id: string;
  userId: string;
  pluginId: string;
  accountId: string;
  modelId: string;
  canonicalId: string;
  displayName: string;
  capabilities: string[];
  reasoningProfiles: ReasoningProfileBinding[];
  quotaPoolId: string | null;
  contextLength: number | null;
  enabled: boolean;
  source: 'discovered' | 'manifest' | 'manual';
  createdAt: number;
  updatedAt: number;
}

export interface HierarchicalCatalogAccountNode {
  account: ProviderAccountView;
  quotaPools: ProviderQuotaPoolView[];
  deployments: ProviderModelDeploymentView[];
}

export interface HierarchicalCatalogProvider {
  pluginId: string;
  pluginName: string;
  pluginType: string;
  accounts: HierarchicalCatalogAccountNode[];
}

export interface QuotaDashboardPoolItem {
  pool: ProviderQuotaPoolView;
  accountName: string;
  accountStatus: ProviderAccountStatus;
  billingKind: ProviderAccountBillingKind;
  authType: ProviderAccountAuthType;
  planName: string | null;
  pluginName: string;
  tokenExpiresAt: number | null;
}

export interface QuotaDashboardUnitTotal {
  unit: QuotaUnit;
  poolCount: number;
  knownLimitPools: number;
  unknownLimitPools: number;
  totalLimit: number | null;
  totalUsed: number | null;
  totalRemaining: number | null;
}

export interface QuotaDashboardSummary {
  uniquePoolCount: number;
  availableCount: number;
  nearLimitCount: number;
  exhaustedCount: number;
  restrictedCount: number;
  unknownCount: number;
  measuredPoolCount: number;
  estimatedPoolCount: number;
  unknownSourcePoolCount: number;
  expiringAccountCount: number;
  expiredAccountCount: number;
  byUnit: QuotaDashboardUnitTotal[];
}

export interface QuotaDashboardData {
  generatedAt: number;
  summary: QuotaDashboardSummary;
  pools: QuotaDashboardPoolItem[];
  expiringAccounts: ProviderAccountView[];
}

export interface CreateProviderAccountInput {
  pluginId: string;
  displayName: string;
  authType: ProviderAccountAuthType;
  billingKind?: ProviderAccountBillingKind;
  planName?: string | null;
  secret?: string | null;
  refreshToken?: string | null;
  isDefault?: boolean;
  tokenExpiresAt?: number | null;
  metadata?: ProviderAccountMetadata;
  initialModels?: string[];
}

export interface UpdateProviderAccountInput {
  displayName?: string;
  planName?: string | null;
  billingKind?: ProviderAccountBillingKind;
  authType?: ProviderAccountAuthType;
  status?: ProviderAccountStatus;
  secret?: string | null;
  refreshToken?: string | null;
  isDefault?: boolean;
  tokenExpiresAt?: number | null;
  metadata?: ProviderAccountMetadata;
}

export interface QuotaWindowInput {
  windowId?: string;
  label: string;
  windowType: QuotaWindowType;
  windowDurationMs?: number | null;
  unit: QuotaUnit;
  limit?: number | null;
  used?: number | null;
  remaining?: number | null;
  resetAt?: number | null;
  source?: QuotaSourceKind;
}

export interface UpsertQuotaPoolInput {
  id?: string;
  poolKey: string;
  displayName: string;
  scopeKind: QuotaPoolScopeKind;
  unit: QuotaUnit;
  sourceKind?: QuotaSourceKind;
  concurrencyLimit?: number | null;
  concurrencyActive?: number;
  status?: QuotaPoolStatus;
  windows?: QuotaWindowInput[];
  restrictionNote?: string | null;
}

export interface UpdateDeploymentBindingInput {
  displayName?: string;
  quotaPoolId?: string | null;
  enabled?: boolean;
  reasoningProfiles?: ReasoningProfileBinding[];
}

export interface ProviderAccountTestResult {
  account: ProviderAccountView;
  ok: boolean;
  checkStatus: ProviderAccountCheckStatus;
  message: string;
  observedWindows: QuotaWindow[];
  discoveredModels?: string[];
}
