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
import { getPersistence } from '../persistence/index.js';
import type {
  StoredProviderAccount,
  StoredProviderModelDeployment,
  StoredProviderQuotaPool,
} from '../persistence/extensionTypes.js';
import type {
  CreateProviderAccountInput,
  HierarchicalCatalogAccountNode,
  HierarchicalCatalogProvider,
  Plugin,
  ProviderAccountAuthType,
  ProviderAccountBillingKind,
  ProviderAccountCheckStatus,
  ProviderAccountMetadata,
  ProviderAccountStatus,
  ProviderAccountTestResult,
  ProviderAccountView,
  ProviderAuthCapabilities,
  ProviderModelDeploymentView,
  ProviderQuotaPoolView,
  QuotaDashboardData,
  QuotaPoolScopeKind,
  QuotaSourceKind,
  QuotaUnit,
  QuotaWindow,
  ReasoningProfileBinding,
  UpdateDeploymentBindingInput,
  UpdateProviderAccountInput,
  UpsertQuotaPoolInput,
} from '../types/index.js';
import { userModel } from '../models/userModel.js';
import codexOAuthService, {
  CODEX_OAUTH_CLIENT_ID,
  CODEX_OAUTH_PLUGIN_ID,
  extractCodexTokenIdentity,
  getCodexOAuthTokenUrl,
  type CodexTokenIdentity,
} from './codexOAuthService.js';
import {
  ANTIGRAVITY_OAUTH_PLUGIN_ID,
  CLAUDE_OAUTH_PLUGIN_ID,
  CLI_CHAT_PLUGIN_IDS,
  CODEBUDDY_OAUTH_PLUGIN_ID,
  DEEPSEEK_OAUTH_PLUGIN_ID,
  DEFAULT_GITHUB_DOMAIN,
  fetchCopilotModels,
  fetchCopilotSessionToken,
  fetchCopilotUsageSnapshot,
  fetchKimiModels,
  fetchKimiUsageSnapshot,
  GEMINI_OAUTH_PLUGIN_ID,
  getDefaultCopilotApiBase,
  getXaiApiBaseUrl,
  GITHUB_COPILOT_PLUGIN_ID,
  KIMI_OAUTH_PLUGIN_ID,
  OAUTH_ONLY_PLUGIN_IDS,
  QODER_OAUTH_PLUGIN_ID,
  refreshKimiOAuthToken,
  refreshXaiOAuthToken,
  resolveKimiEndpoints,
  WORKBUDDY_ACCOUNT_PLUGIN_ID,
  XAI_OAUTH_PLUGIN_ID,
} from './oauthProviderAdapters.js';
import {
  fetchCodebuddyQuota,
  fetchDeepSeekAccountStatus,
  getDeepSeekPlatformOrigin,
  hasLocalCodebuddySession,
  hasLocalWorkbuddySession,
} from './ccSwitchHttpAdapters.js';
import cliOAuthService, { cleanupProfileDir } from './cliOAuthService.js';
import cliInstallerService, {
  isCliAutoInstallEnabled,
  isPluginCliInstallable,
} from './cliInstallerService.js';
import pluginActivationService from './pluginActivationService.js';
import { encryptionService } from './encryptionService.js';
import { notificationService } from './notificationService.js';
import { recordAuditEvent } from './securityAuditService.js';
import { createLogger } from '../utils/logger.js';
import {
  computeQuotaPoolStatus,
  effectiveWindowRemaining,
  normalizeQuotaWindow,
  parseProviderRateLimitHeaders,
  summarizeQuotaDashboard,
} from '../utils/quotaHeaders.js';
import {
  maskCredentialHint,
  redactSensitiveError,
} from '../utils/secretRedaction.js';
import {
  isProviderHttpError,
  isProviderTimeout,
  providerRequest,
  ProviderNetworkError,
} from '../utils/providerFetch.js';
import {
  assertSafePluginEndpoint,
  buildPluginModelDiscoveryHeaders,
  resolvePluginModelsEndpoint,
} from '../utils/pluginValidation.js';
import { inferReasoningFromModelId } from '../utils/pluginModelCatalog.js';

const logger = createLogger('services:provider-accounts');

export const CODEX_CLI_FOLLOW_PROFILE = 'codex_cli_follow';
export { OAUTH_ONLY_PLUGIN_IDS };
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const DEFAULT_EXPIRY_WARNING_MS = 24 * 60 * 60 * 1000;
const CONNECTION_TEST_TIMEOUT_MS = 8_000;

interface DecryptedSecretEnvelope {
  secret: string;
  refreshToken?: string;
  tokenUrl?: string;
  clientId?: string;
}

export interface ExecutionAccountResolution {
  account: ProviderAccountView;
  secret: string | null;
  externalAccountId?: string | null;
  endpointOverride?: string | null;
  deviceId?: string | null;
  deployment: ProviderModelDeploymentView | null;
  quotaPool: ProviderQuotaPoolView | null;
  concurrencyAcquired: boolean;
}

export type OAuthRefreshHandler = (params: {
  account: ProviderAccountView;
  refreshToken: string;
  tokenUrl?: string;
  clientId?: string;
  signal?: AbortSignal;
}) => Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresAtMs?: number;
}>;

export class ProviderAccountError extends Error {
  constructor(
    message: string,
    readonly statusCode: number = 400
  ) {
    super(message);
    this.name = 'ProviderAccountError';
  }
}

export class ProviderAccountAuthError extends ProviderAccountError {
  constructor(message: string, statusCode: number = 401) {
    super(message, statusCode);
    this.name = 'ProviderAccountAuthError';
  }
}

export class ProviderAccountQuotaError extends ProviderAccountError {
  constructor(
    message: string,
    statusCode: number = 429,
    readonly details?: {
      accountId: string;
      poolId?: string;
      resetAt?: number | null;
    }
  ) {
    super(message, statusCode);
    this.name = 'ProviderAccountQuotaError';
  }
}

const VALID_AUTH_TYPES: readonly ProviderAccountAuthType[] = [
  'api_key',
  'oauth',
  'device_login',
  'local_cli',
  'gateway',
];
const VALID_BILLING_KINDS: readonly ProviderAccountBillingKind[] = [
  'api_usage',
  'cli_subscription',
  'local',
  'gateway',
];
const VALID_STATUSES: readonly ProviderAccountStatus[] = [
  'active',
  'disabled',
  'expired',
  'revoked',
  'rate_limited',
  'error',
];
const VALID_UNITS: readonly QuotaUnit[] = [
  'requests',
  'tokens',
  'compute_units',
  'credits',
];
const VALID_SCOPE_KINDS: readonly QuotaPoolScopeKind[] = [
  'account',
  'shared_models',
  'model',
  'reasoning_profile',
];
const VALID_SOURCE_KINDS: readonly QuotaSourceKind[] = [
  'measured',
  'estimated',
  'unknown',
];

function inferBillingKind(
  authType: ProviderAccountAuthType,
  pluginId: string
): ProviderAccountBillingKind {
  if (authType === 'local_cli' || authType === 'device_login') {
    return 'cli_subscription';
  }
  if (authType === 'gateway') return 'gateway';
  if (OAUTH_ONLY_PLUGIN_IDS.has(pluginId) || pluginId === 'kimi-code') {
    return 'cli_subscription';
  }
  if (pluginId === 'llama-cpp' || pluginId === 'mlx-lm') {
    return 'local';
  }
  return 'api_usage';
}

export function buildCanonicalDeploymentId(
  pluginId: string,
  accountId: string,
  modelId: string
): string {
  return `${pluginId}:${accountId}:${modelId}`;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function sanitizeMetadata(
  raw: ProviderAccountMetadata | undefined,
  maskedHint: string | null
): ProviderAccountMetadata {
  return {
    ...(maskedHint ? { maskedHint } : {}),
    ...(raw?.externalAccountId
      ? { externalAccountId: String(raw.externalAccountId).slice(0, 128) }
      : {}),
    ...(raw?.providerIdentityId
      ? { providerIdentityId: String(raw.providerIdentityId).slice(0, 256) }
      : {}),
    ...(raw?.providerEmail
      ? { providerEmail: String(raw.providerEmail).slice(0, 256) }
      : {}),
    ...(raw?.providerSubject
      ? { providerSubject: String(raw.providerSubject).slice(0, 256) }
      : {}),
    ...(raw?.oauthTokenUrl
      ? { oauthTokenUrl: String(raw.oauthTokenUrl).slice(0, 512) }
      : {}),
    ...(raw?.oauthTokenEndpoint
      ? { oauthTokenEndpoint: String(raw.oauthTokenEndpoint).slice(0, 512) }
      : {}),
    ...(raw?.oauthClientId
      ? { oauthClientId: String(raw.oauthClientId).slice(0, 128) }
      : {}),
    ...(raw?.oauthRegion === 'mainland-cn' || raw?.oauthRegion === 'global'
      ? { oauthRegion: raw.oauthRegion }
      : {}),
    ...(raw?.oauthHost
      ? { oauthHost: String(raw.oauthHost).slice(0, 256) }
      : {}),
    ...(raw?.apiBaseUrl
      ? { apiBaseUrl: String(raw.apiBaseUrl).slice(0, 512) }
      : {}),
    ...(raw?.githubDomain
      ? { githubDomain: String(raw.githubDomain).slice(0, 256) }
      : {}),
    ...(raw?.copilotApiEndpoint
      ? { copilotApiEndpoint: String(raw.copilotApiEndpoint).slice(0, 512) }
      : {}),
    ...(raw?.deviceId ? { deviceId: String(raw.deviceId).slice(0, 128) } : {}),
    ...(raw?.cliProfile
      ? { cliProfile: String(raw.cliProfile).slice(0, 128) }
      : {}),
    ...(raw?.organizationName
      ? { organizationName: String(raw.organizationName).slice(0, 256) }
      : {}),
    ...(raw?.rateLimitTier
      ? { rateLimitTier: String(raw.rateLimitTier).slice(0, 128) }
      : {}),
    ...(raw?.codebuddyDomain
      ? { codebuddyDomain: String(raw.codebuddyDomain).slice(0, 256) }
      : {}),
    ...(raw?.enterpriseId
      ? { enterpriseId: String(raw.enterpriseId).slice(0, 128) }
      : {}),
    ...(raw?.gatewayLabel
      ? { gatewayLabel: String(raw.gatewayLabel).slice(0, 128) }
      : {}),
  };
}

function encodeEncryptedEnvelope(
  envelope: DecryptedSecretEnvelope
): string | null {
  if (!envelope.secret && !envelope.refreshToken) return null;
  return encryptionService.encrypt(JSON.stringify(envelope));
}

function decodeEncryptedEnvelope(
  encrypted: string | null
): DecryptedSecretEnvelope | null {
  if (!encrypted) return null;
  const plaintext = encryptionService.decryptAuthenticated(encrypted);
  if (plaintext.startsWith('{')) {
    try {
      const parsed = JSON.parse(plaintext) as Partial<DecryptedSecretEnvelope>;
      return {
        secret: typeof parsed.secret === 'string' ? parsed.secret : '',
        ...(typeof parsed.refreshToken === 'string' && parsed.refreshToken
          ? { refreshToken: parsed.refreshToken }
          : {}),
        ...(typeof parsed.tokenUrl === 'string' && parsed.tokenUrl
          ? { tokenUrl: parsed.tokenUrl }
          : {}),
        ...(typeof parsed.clientId === 'string' && parsed.clientId
          ? { clientId: parsed.clientId }
          : {}),
      };
    } catch {
      return { secret: plaintext };
    }
  }
  return { secret: plaintext };
}

function toAccountView(row: StoredProviderAccount): ProviderAccountView {
  const metadata = parseJson<ProviderAccountMetadata>(row.metadata_json, {});
  return {
    id: row.id,
    userId: row.user_id,
    pluginId: row.plugin_id,
    displayName: row.display_name,
    authType: row.auth_type,
    billingKind: row.billing_kind,
    planName: row.plan_name,
    status: row.status,
    isDefault: row.is_default === 1,
    hasSecret: Boolean(row.encrypted_secret),
    maskedHint: metadata.maskedHint ?? null,
    tokenExpiresAt: row.token_expires_at,
    lastCheckedAt: row.last_checked_at,
    lastCheckStatus:
      (row.last_check_status as ProviderAccountCheckStatus | null) ?? null,
    lastCheckMessage: row.last_check_message,
    lastErrorAt: row.last_error_at,
    revokedAt: row.revoked_at,
    metadata,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toDeploymentView(
  row: StoredProviderModelDeployment
): ProviderModelDeploymentView {
  return {
    id: row.id,
    userId: row.user_id,
    pluginId: row.plugin_id,
    accountId: row.account_id,
    modelId: row.model_id,
    canonicalId: row.canonical_id,
    displayName: row.display_name,
    capabilities: parseJson<string[]>(row.capabilities_json, ['chat']),
    reasoningProfiles: parseJson<ReasoningProfileBinding[]>(
      row.reasoning_profiles_json,
      []
    ),
    quotaPoolId: row.quota_pool_id,
    contextLength: row.context_length,
    enabled: row.enabled === 1,
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toPoolView(
  row: StoredProviderQuotaPool,
  deployments: readonly ProviderModelDeploymentView[],
  now = Date.now()
): ProviderQuotaPoolView {
  const windows = parseJson<QuotaWindow[]>(row.windows_json, []);
  const attachedDeployments = deployments.filter(
    deployment => deployment.quotaPoolId === row.id
  );
  const attachedReasoningProfiles = deployments.reduce((count, deployment) => {
    const matches = deployment.reasoningProfiles.filter(
      profile => profile.quotaPoolId === row.id
    ).length;
    return count + matches;
  }, 0);

  const computedStatus = computeQuotaPoolStatus({
    windows,
    concurrencyLimit: row.concurrency_limit,
    concurrencyActive: row.concurrency_active,
    explicitStatus: row.status,
    restrictionNote: row.restriction_note,
    now,
  });

  return {
    id: row.id,
    accountId: row.account_id,
    userId: row.user_id,
    pluginId: row.plugin_id,
    poolKey: row.pool_key,
    displayName: row.display_name,
    scopeKind: row.scope_kind,
    unit: row.unit,
    sourceKind: row.source_kind,
    concurrencyLimit: row.concurrency_limit,
    concurrencyActive: row.concurrency_active,
    status: computedStatus,
    windows,
    restrictionNote: row.restriction_note,
    attachedDeploymentCount: attachedDeployments.length,
    attachedDeploymentIds: attachedDeployments.map(item => item.id),
    attachedReasoningProfileCount: attachedReasoningProfiles,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function buildDefaultReasoningProfiles(
  plugin: Plugin | null | undefined,
  modelId: string,
  existing?: readonly ReasoningProfileBinding[]
): ReasoningProfileBinding[] {
  if (existing && existing.length > 0) return [...existing];
  const supportsReasoning =
    plugin?.model_reasoning?.[modelId] ?? inferReasoningFromModelId(modelId);
  if (!supportsReasoning) {
    return [
      { id: 'default', label: 'Default', effort: 'default', quotaPoolId: null },
    ];
  }
  return [
    { id: 'default', label: 'Default', effort: 'default', quotaPoolId: null },
    { id: 'low', label: 'Low reasoning', effort: 'low', quotaPoolId: null },
    {
      id: 'medium',
      label: 'Medium reasoning',
      effort: 'medium',
      quotaPoolId: null,
    },
    { id: 'high', label: 'High reasoning', effort: 'high', quotaPoolId: null },
  ];
}

function fallbackPluginFingerprint(pluginId: string): string {
  return createHash('sha256')
    .update(`provider-account:${pluginId}`)
    .digest('hex');
}

class ProviderAccountService {
  /** Single-flight OAuth refresh locks keyed strictly per account ID. */
  private readonly refreshLocks = new Map<
    string,
    Promise<DecryptedSecretEnvelope>
  >();

  private repositories() {
    return getPersistence(encryptionService).repositories.extensions;
  }

  private async getPluginSafe(
    pluginId: string,
    userId: string
  ): Promise<Plugin | null> {
    try {
      const { default: pluginService } = await import('./pluginService.js');
      return await pluginService.getPlugin(pluginId, userId);
    } catch {
      return null;
    }
  }

  private async getRoutingFingerprints(
    plugin: Plugin | null,
    pluginId: string,
    userId: string
  ): Promise<{ current: string; previous: string }> {
    if (!plugin) {
      const fallback = fallbackPluginFingerprint(pluginId);
      return { current: fallback, previous: fallback };
    }
    const { default: pluginService } = await import('./pluginService.js');
    return pluginService.getCredentialRoutingAuthFingerprints(plugin, userId);
  }

  async isCodexCliPermitted(userId: string): Promise<boolean> {
    if (process.env.CODEX_OAUTH_MODELS_ENABLED === 'false') {
      return false;
    }
    try {
      const user = await userModel.getUserById(userId || 'default');
      return user?.role === 'admin';
    } catch (error) {
      logger.warn('Failed to resolve Codex CLI permission:', error);
      return false;
    }
  }

  async getProviderAuthCapabilities(
    userId: string,
    pluginId: string,
    options?: { isAdmin?: boolean }
  ): Promise<ProviderAuthCapabilities> {
    const trimmedId = pluginId.trim();
    if (!trimmedId) {
      throw new ProviderAccountError('pluginId is required', 400);
    }

    const resolveIsAdmin = async (): Promise<boolean> => {
      if (options?.isAdmin !== undefined) return options.isAdmin;
      const actor = await userModel.getUserById(userId).catch(() => null);
      return actor?.role === 'admin';
    };

    if (trimmedId === CODEX_OAUTH_PLUGIN_ID) {
      const codexEnabled = process.env.CODEX_OAUTH_MODELS_ENABLED !== 'false';
      const permitted = await this.isCodexCliPermitted(userId);
      const cliInfo =
        codexEnabled && permitted
          ? codexOAuthService.getCliSessionInfo()
          : null;
      const available = Boolean(cliInfo?.available);
      return {
        pluginId: trimmedId,
        supportedAuthTypes:
          permitted && available ? ['oauth', 'local_cli'] : ['oauth'],
        defaultBillingKind: 'cli_subscription',
        oauthFlowType: codexEnabled ? 'pkce_loopback' : 'none',
        interactiveOAuth: {
          supported: codexEnabled,
          provider: codexEnabled ? 'codex-chatgpt' : null,
          mode: codexEnabled ? 'pkce_loopback' : null,
          reason: codexEnabled
            ? null
            : 'Codex OAuth is disabled (CODEX_OAUTH_MODELS_ENABLED=false).',
        },
        codexCliSession: {
          supported: codexEnabled,
          available,
          permitted,
          activeAccount:
            permitted && cliInfo?.available
              ? {
                  externalAccountId: cliInfo.externalAccountId,
                  email: cliInfo.email,
                  displayName: cliInfo.displayName,
                  planName: cliInfo.planName,
                  expiresAtMs: cliInfo.expiresAtMs,
                }
              : null,
        },
      };
    }

    if (
      trimmedId === GITHUB_COPILOT_PLUGIN_ID ||
      trimmedId === XAI_OAUTH_PLUGIN_ID ||
      trimmedId === KIMI_OAUTH_PLUGIN_ID
    ) {
      return {
        pluginId: trimmedId,
        supportedAuthTypes: ['device_login', 'oauth'],
        defaultBillingKind: 'cli_subscription',
        oauthFlowType: 'device_code',
        ...(trimmedId === KIMI_OAUTH_PLUGIN_ID
          ? { oauthRegions: ['mainland-cn', 'global'] }
          : {}),
        interactiveOAuth: {
          supported: true,
          provider: trimmedId,
          mode: 'device_code',
          reason: null,
        },
        codexCliSession: {
          supported: false,
          available: false,
          permitted: false,
          activeAccount: null,
        },
      };
    }

    if (
      trimmedId === CLAUDE_OAUTH_PLUGIN_ID ||
      trimmedId === ANTIGRAVITY_OAUTH_PLUGIN_ID ||
      trimmedId === GEMINI_OAUTH_PLUGIN_ID
    ) {
      const [rt, isAdmin] = await Promise.all([
        cliOAuthService.getCliRuntimeStatus(trimmedId),
        resolveIsAdmin(),
      ]);
      const installable = isPluginCliInstallable(trimmedId);
      return {
        pluginId: trimmedId,
        supportedAuthTypes: ['oauth', 'local_cli'],
        defaultBillingKind: 'cli_subscription',
        oauthFlowType: 'cli_paste',
        interactiveOAuth: {
          supported: rt.available,
          provider: trimmedId,
          mode: 'cli_paste',
          canImportLocal: rt.canImportLocal,
          cliDetected: rt.available,
          cliName: rt.cliName,
          supportsCodePaste: true,
          installable,
          canInstallCli: installable && isCliAutoInstallEnabled() && isAdmin,
          installJob: cliInstallerService.getInstallStatus(trimmedId),
          reason: rt.reason,
        },
        codexCliSession: {
          supported: false,
          available: false,
          permitted: false,
          activeAccount: null,
        },
      };
    }

    if (trimmedId === QODER_OAUTH_PLUGIN_ID) {
      const [rtGlobal, rtCn, isAdmin] = await Promise.all([
        cliOAuthService.getCliRuntimeStatus(trimmedId, 'global'),
        cliOAuthService.getCliRuntimeStatus(trimmedId, 'mainland-cn'),
        resolveIsAdmin(),
      ]);
      const cliDetected = rtGlobal.available || rtCn.available;
      const canImportLocal = rtGlobal.canImportLocal || rtCn.canImportLocal;
      const installable = isPluginCliInstallable(trimmedId);
      return {
        pluginId: trimmedId,
        supportedAuthTypes: ['oauth', 'local_cli'],
        defaultBillingKind: 'cli_subscription',
        oauthFlowType: 'cli_paste',
        oauthRegions: ['global', 'mainland-cn'],
        interactiveOAuth: {
          supported: cliDetected,
          provider: trimmedId,
          mode: 'cli_paste',
          canImportLocal,
          cliDetected,
          cliName: rtCn.available && !rtGlobal.available ? 'qodercn' : 'qoder',
          supportsCodePaste: false,
          installable,
          canInstallCli: installable && isCliAutoInstallEnabled() && isAdmin,
          installJob:
            cliInstallerService.getInstallStatus(
              trimmedId,
              rtCn.available && !rtGlobal.available ? 'mainland-cn' : 'global'
            ) ?? cliInstallerService.getInstallStatus(trimmedId, 'mainland-cn'),
          reason: cliDetected ? null : rtGlobal.reason,
        },
        codexCliSession: {
          supported: false,
          available: false,
          permitted: false,
          activeAccount: null,
        },
      };
    }

    if (trimmedId === DEEPSEEK_OAUTH_PLUGIN_ID) {
      return {
        pluginId: trimmedId,
        supportedAuthTypes: ['oauth'],
        defaultBillingKind: 'cli_subscription',
        oauthFlowType: 'pkce_loopback',
        interactiveOAuth: {
          supported: true,
          provider: trimmedId,
          mode: 'pkce_loopback',
          canImportLocal: false,
          reason: null,
        },
        codexCliSession: {
          supported: false,
          available: false,
          permitted: false,
          activeAccount: null,
        },
      };
    }

    if (trimmedId === CODEBUDDY_OAUTH_PLUGIN_ID) {
      const [rt, canImportLocal, isAdmin] = await Promise.all([
        cliOAuthService.getCliRuntimeStatus(trimmedId),
        hasLocalCodebuddySession(),
        resolveIsAdmin(),
      ]);
      const installable = isPluginCliInstallable(trimmedId);
      return {
        pluginId: trimmedId,
        supportedAuthTypes: ['oauth', 'local_cli'],
        defaultBillingKind: 'cli_subscription',
        oauthFlowType: 'local_import',
        interactiveOAuth: {
          supported: canImportLocal,
          provider: trimmedId,
          mode: 'local_import',
          canImportLocal,
          cliDetected: rt.available,
          cliName: rt.cliName,
          installable,
          canInstallCli: installable && isCliAutoInstallEnabled() && isAdmin,
          installJob: cliInstallerService.getInstallStatus(trimmedId),
          reason: canImportLocal
            ? null
            : 'No local CodeBuddy login snapshot found. Sign in via CodeBuddy CLI or IDE first, then click Import local session.',
        },
        codexCliSession: {
          supported: false,
          available: false,
          permitted: false,
          activeAccount: null,
        },
      };
    }

    if (trimmedId === WORKBUDDY_ACCOUNT_PLUGIN_ID) {
      const canImportLocal = await hasLocalWorkbuddySession();
      return {
        pluginId: trimmedId,
        supportedAuthTypes: ['local_cli'],
        defaultBillingKind: 'cli_subscription',
        oauthFlowType: 'local_import',
        interactiveOAuth: {
          supported: canImportLocal,
          provider: trimmedId,
          mode: 'local_import',
          canImportLocal,
          reason: canImportLocal
            ? null
            : 'No local WorkBuddy desktop snapshot found. Sign in via WorkBuddy Desktop first, then click Import local session.',
        },
        codexCliSession: {
          supported: false,
          available: false,
          permitted: false,
          activeAccount: null,
        },
      };
    }

    if (trimmedId === 'llama-cpp' || trimmedId === 'mlx-lm') {
      return {
        pluginId: trimmedId,
        supportedAuthTypes: ['local_cli', 'api_key'],
        defaultBillingKind: 'local',
        oauthFlowType: 'none',
        interactiveOAuth: {
          supported: false,
          provider: null,
          mode: null,
          reason: null,
        },
        codexCliSession: {
          supported: false,
          available: false,
          permitted: false,
          activeAccount: null,
        },
      };
    }

    if (trimmedId === 'openrouter') {
      return {
        pluginId: trimmedId,
        supportedAuthTypes: ['api_key', 'gateway'],
        defaultBillingKind: 'api_usage',
        oauthFlowType: 'none',
        interactiveOAuth: {
          supported: false,
          provider: null,
          mode: null,
          reason: null,
        },
        codexCliSession: {
          supported: false,
          available: false,
          permitted: false,
          activeAccount: null,
        },
      };
    }

    return {
      pluginId: trimmedId,
      supportedAuthTypes: ['api_key'],
      defaultBillingKind: 'api_usage',
      oauthFlowType: 'none',
      interactiveOAuth: {
        supported: false,
        provider: null,
        mode: null,
        reason: null,
      },
      codexCliSession: {
        supported: false,
        available: false,
        permitted: false,
        activeAccount: null,
      },
    };
  }

  async hasConfiguredAccount(
    userId: string,
    pluginId: string
  ): Promise<boolean> {
    const accounts = await this.repositories().providerAccounts.listByUser(
      userId,
      pluginId
    );
    return accounts.length > 0;
  }

  /**
   * Resolves the stored secret for a plugin's active default (or explicit) PF03
   * account without falling back to another account or mutating concurrency.
   */
  async resolveCredentialForPlugin(
    userId: string,
    plugin: Plugin,
    explicitAccountId?: string,
    now = Date.now()
  ): Promise<{ hasAccounts: boolean; secret: string | null }> {
    const accounts = await this.repositories().providerAccounts.listByUser(
      userId,
      plugin.id
    );
    if (accounts.length === 0) {
      return { hasAccounts: false, secret: null };
    }

    const targetRow = explicitAccountId
      ? accounts.find(account => account.id === explicitAccountId)
      : (accounts.find(account => account.is_default === 1) ??
        accounts.find(account => account.status === 'active') ??
        accounts[0]);

    if (!targetRow) {
      return { hasAccounts: true, secret: null };
    }
    if (
      targetRow.status === 'revoked' ||
      targetRow.status === 'disabled' ||
      targetRow.status === 'expired'
    ) {
      return { hasAccounts: true, secret: null };
    }

    const meta = parseJson<ProviderAccountMetadata>(
      targetRow.metadata_json,
      {}
    );
    if (
      targetRow.plugin_id === CODEX_OAUTH_PLUGIN_ID &&
      targetRow.auth_type === 'local_cli' &&
      meta.cliProfile === CODEX_CLI_FOLLOW_PROFILE
    ) {
      const permitted = await this.isCodexCliPermitted(userId);
      if (!permitted || !codexOAuthService.isAvailable()) {
        return { hasAccounts: true, secret: null };
      }
      return {
        hasAccounts: true,
        secret: codexOAuthService.getCachedAccessToken(),
      };
    }

    if (
      meta.cliProfile &&
      targetRow.plugin_id !== CODEBUDDY_OAUTH_PLUGIN_ID &&
      CLI_CHAT_PLUGIN_IDS.has(targetRow.plugin_id)
    ) {
      return {
        hasAccounts: true,
        secret: `cli-profile:${meta.cliProfile}`,
      };
    }

    if (!targetRow.encrypted_secret) {
      return { hasAccounts: true, secret: null };
    }

    if (targetRow.routing_auth_fingerprint) {
      const bindings = await this.getRoutingFingerprints(
        plugin,
        plugin.id,
        userId
      );
      if (
        targetRow.routing_auth_fingerprint !== bindings.current &&
        targetRow.routing_auth_fingerprint !== bindings.previous
      ) {
        return { hasAccounts: true, secret: null };
      }
    }

    const envelope = decodeEncryptedEnvelope(targetRow.encrypted_secret);
    const hasRefreshBackup =
      OAUTH_ONLY_PLUGIN_IDS.has(plugin.id) &&
      targetRow.status === 'active' &&
      Boolean(envelope?.refreshToken);

    if (
      targetRow.token_expires_at !== null &&
      targetRow.token_expires_at <= now &&
      !hasRefreshBackup
    ) {
      return { hasAccounts: true, secret: null };
    }

    return {
      hasAccounts: true,
      secret:
        envelope?.secret || (hasRefreshBackup ? envelope!.refreshToken! : null),
    };
  }

  async listAccounts(
    userId: string,
    filters: {
      pluginId?: string;
      billingKind?: ProviderAccountBillingKind;
    } = {}
  ): Promise<ProviderAccountView[]> {
    const rows = await this.repositories().providerAccounts.listByUser(
      userId,
      filters.pluginId
    );
    const views = rows.map(toAccountView);
    return filters.billingKind
      ? views.filter(account => account.billingKind === filters.billingKind)
      : views;
  }

  async getAccount(
    accountId: string,
    userId: string
  ): Promise<ProviderAccountView | null> {
    const row = await this.repositories().providerAccounts.findById(
      accountId,
      userId
    );
    return row ? toAccountView(row) : null;
  }

  async createAccount(
    userId: string,
    input: CreateProviderAccountInput
  ): Promise<ProviderAccountView> {
    const pluginId = input.pluginId?.trim();
    const displayName = input.displayName?.trim();
    if (!pluginId) {
      throw new ProviderAccountError('pluginId is required', 400);
    }
    if (!displayName) {
      throw new ProviderAccountError('displayName is required', 400);
    }
    if (!VALID_AUTH_TYPES.includes(input.authType)) {
      throw new ProviderAccountError('Invalid authType', 400);
    }
    const billingKind =
      input.billingKind ?? inferBillingKind(input.authType, pluginId);
    if (!VALID_BILLING_KINDS.includes(billingKind)) {
      throw new ProviderAccountError('Invalid billingKind', 400);
    }

    const plugin = await this.getPluginSafe(pluginId, userId);
    const existingAccounts =
      await this.repositories().providerAccounts.listByUser(userId, pluginId);
    const hasActiveDefault = existingAccounts.some(
      item => item.is_default === 1 && item.status !== 'revoked'
    );
    const isDefault =
      input.isDefault !== undefined
        ? Boolean(input.isDefault)
        : !hasActiveDefault;

    const rawSecret = input.secret?.trim() || '';
    const rawRefreshToken = input.refreshToken?.trim() || '';
    const maskedHint = maskCredentialHint(rawSecret);
    const metadata = sanitizeMetadata(input.metadata, maskedHint);
    const encryptedSecret = encodeEncryptedEnvelope({
      secret: rawSecret,
      ...(rawRefreshToken ? { refreshToken: rawRefreshToken } : {}),
      ...(metadata.oauthTokenUrl ? { tokenUrl: metadata.oauthTokenUrl } : {}),
      ...(metadata.oauthClientId ? { clientId: metadata.oauthClientId } : {}),
    });

    const fingerprints = encryptedSecret
      ? await this.getRoutingFingerprints(plugin, pluginId, userId)
      : null;

    const now = Date.now();
    const tokenExpiresAt =
      input.tokenExpiresAt !== undefined && input.tokenExpiresAt !== null
        ? Math.round(input.tokenExpiresAt)
        : null;
    const status: ProviderAccountStatus =
      tokenExpiresAt !== null && tokenExpiresAt <= now ? 'expired' : 'active';

    const record: StoredProviderAccount = {
      id: randomUUID(),
      user_id: userId,
      plugin_id: pluginId,
      display_name: displayName,
      auth_type: input.authType,
      billing_kind: billingKind,
      plan_name: input.planName?.trim() || null,
      status,
      is_default: isDefault ? 1 : 0,
      encrypted_secret: encryptedSecret,
      routing_auth_fingerprint: fingerprints?.current ?? null,
      token_expires_at: tokenExpiresAt,
      last_checked_at: null,
      last_check_status: null,
      last_check_message: null,
      last_error_at: null,
      revoked_at: null,
      metadata_json: JSON.stringify(metadata),
      created_at: now,
      updated_at: now,
    };

    await this.repositories().providerAccounts.insert(record);

    const defaultPoolId = randomUUID();
    await this.repositories().providerQuotaPools.upsert({
      id: defaultPoolId,
      account_id: record.id,
      user_id: userId,
      plugin_id: pluginId,
      pool_key: 'default',
      display_name: `${displayName} quota`,
      scope_kind: 'account',
      unit: 'requests',
      source_kind: 'unknown',
      concurrency_limit: null,
      concurrency_active: 0,
      status: 'unknown',
      windows_json: '[]',
      restriction_note: null,
      created_at: now,
      updated_at: now,
    });

    const seedModels =
      input.initialModels && input.initialModels.length > 0
        ? input.initialModels
        : (plugin?.model_map ?? []);
    if (seedModels.length > 0) {
      await this.syncAccountCatalog(record.id, userId, seedModels, {
        plugin,
        defaultPoolId,
        source: input.initialModels?.length ? 'manual' : 'manifest',
      });
    }

    recordAuditEvent({
      actorUserId: userId,
      action: 'provider.account.create',
      targetType: 'provider-account',
      targetId: record.id,
      result: 'success',
      details: {
        pluginId,
        authType: input.authType,
        billingKind,
        isDefault,
      },
    });

    return toAccountView(record);
  }

  async updateAccount(
    accountId: string,
    userId: string,
    input: UpdateProviderAccountInput
  ): Promise<ProviderAccountView> {
    const existing = await this.repositories().providerAccounts.findById(
      accountId,
      userId
    );
    if (!existing) {
      throw new ProviderAccountError('Provider account not found', 404);
    }

    if (input.authType && !VALID_AUTH_TYPES.includes(input.authType)) {
      throw new ProviderAccountError('Invalid authType', 400);
    }
    if (input.billingKind && !VALID_BILLING_KINDS.includes(input.billingKind)) {
      throw new ProviderAccountError('Invalid billingKind', 400);
    }
    if (input.status && !VALID_STATUSES.includes(input.status)) {
      throw new ProviderAccountError('Invalid status', 400);
    }

    const now = Date.now();
    const existingMeta = parseJson<ProviderAccountMetadata>(
      existing.metadata_json,
      {}
    );
    const hasNewSecret =
      typeof input.secret === 'string' && input.secret.trim().length > 0;
    const hasNewRefresh =
      typeof input.refreshToken === 'string' &&
      input.refreshToken.trim().length > 0;

    if (
      existing.status === 'revoked' &&
      input.status === 'active' &&
      !hasNewSecret &&
      !existing.encrypted_secret
    ) {
      throw new ProviderAccountError(
        'Cannot reactivate a revoked account without supplying a new credential',
        400
      );
    }

    let nextEncrypted = existing.encrypted_secret;
    let nextFingerprint = existing.routing_auth_fingerprint;
    let nextHint = existingMeta.maskedHint ?? null;

    if (input.secret === null) {
      nextEncrypted = null;
      nextFingerprint = null;
      nextHint = null;
    } else if (hasNewSecret || hasNewRefresh) {
      const currentEnvelope = existing.encrypted_secret
        ? decodeEncryptedEnvelope(existing.encrypted_secret)
        : null;
      const mergedSecret = hasNewSecret
        ? input.secret!.trim()
        : (currentEnvelope?.secret ?? '');
      const mergedRefresh = hasNewRefresh
        ? input.refreshToken!.trim()
        : currentEnvelope?.refreshToken;
      const mergedTokenUrl =
        input.metadata?.oauthTokenUrl ??
        existingMeta.oauthTokenUrl ??
        currentEnvelope?.tokenUrl ??
        undefined;
      const mergedClientId =
        input.metadata?.oauthClientId ??
        existingMeta.oauthClientId ??
        currentEnvelope?.clientId ??
        undefined;

      nextHint = maskCredentialHint(mergedSecret) ?? nextHint;
      nextEncrypted = encodeEncryptedEnvelope({
        secret: mergedSecret,
        ...(mergedRefresh ? { refreshToken: mergedRefresh } : {}),
        ...(mergedTokenUrl ? { tokenUrl: mergedTokenUrl } : {}),
        ...(mergedClientId ? { clientId: mergedClientId } : {}),
      });
      const plugin = await this.getPluginSafe(existing.plugin_id, userId);
      const bindings = await this.getRoutingFingerprints(
        plugin,
        existing.plugin_id,
        userId
      );
      nextFingerprint = bindings.current;
    }

    const mergedMetadata = sanitizeMetadata(
      { ...existingMeta, ...input.metadata },
      nextHint
    );

    const nextStatus =
      input.status ??
      (hasNewSecret && existing.status === 'revoked'
        ? 'active'
        : existing.status);

    if (input.isDefault === true && nextStatus === 'revoked') {
      throw new ProviderAccountError(
        'A revoked account cannot be set as default',
        400
      );
    }

    const updated = await this.repositories().providerAccounts.update(
      accountId,
      userId,
      {
        ...(input.displayName?.trim()
          ? { display_name: input.displayName.trim() }
          : {}),
        ...(input.planName !== undefined
          ? { plan_name: input.planName?.trim() || null }
          : {}),
        ...(input.authType ? { auth_type: input.authType } : {}),
        ...(input.billingKind ? { billing_kind: input.billingKind } : {}),
        status: nextStatus,
        ...(input.isDefault !== undefined
          ? { is_default: input.isDefault ? 1 : 0 }
          : {}),
        encrypted_secret: nextEncrypted,
        routing_auth_fingerprint: nextFingerprint,
        ...(input.tokenExpiresAt !== undefined
          ? { token_expires_at: input.tokenExpiresAt }
          : {}),
        ...(hasNewSecret && existing.status === 'revoked'
          ? { revoked_at: null }
          : {}),
        metadata_json: JSON.stringify(mergedMetadata),
        updated_at: now,
      }
    );

    if (!updated) {
      throw new ProviderAccountError('Provider account not found', 404);
    }

    recordAuditEvent({
      actorUserId: userId,
      action: 'provider.account.update',
      targetType: 'provider-account',
      targetId: accountId,
      result: 'success',
      details: { pluginId: updated.plugin_id, status: updated.status },
    });

    return toAccountView(updated);
  }

  async setDefaultAccount(
    accountId: string,
    userId: string
  ): Promise<ProviderAccountView> {
    const existing = await this.repositories().providerAccounts.findById(
      accountId,
      userId
    );
    if (!existing) {
      throw new ProviderAccountError('Provider account not found', 404);
    }
    if (existing.status === 'revoked' || existing.status === 'disabled') {
      throw new ProviderAccountError(
        `Cannot activate ${existing.status} account`,
        400
      );
    }

    const ok = await this.repositories().providerAccounts.setDefaultAtomic(
      accountId,
      userId,
      existing.plugin_id,
      Date.now()
    );
    if (!ok) {
      throw new ProviderAccountError('Unable to switch default account', 400);
    }

    recordAuditEvent({
      actorUserId: userId,
      action: 'provider.account.set_default',
      targetType: 'provider-account',
      targetId: accountId,
      result: 'success',
      details: { pluginId: existing.plugin_id },
    });

    const refreshed = await this.repositories().providerAccounts.findById(
      accountId,
      userId
    );
    return toAccountView(refreshed ?? existing);
  }

  async revokeAccount(
    accountId: string,
    userId: string
  ): Promise<ProviderAccountView> {
    const existing = await this.repositories().providerAccounts.findById(
      accountId,
      userId
    );
    if (!existing) {
      throw new ProviderAccountError('Provider account not found', 404);
    }

    const now = Date.now();
    await this.repositories().providerAccounts.revoke(accountId, userId, now);
    const existingMeta = parseJson<ProviderAccountMetadata>(
      existing.metadata_json,
      {}
    );
    delete existingMeta.maskedHint;
    const updated = await this.repositories().providerAccounts.update(
      accountId,
      userId,
      {
        metadata_json: JSON.stringify(existingMeta),
        updated_at: now,
      }
    );

    recordAuditEvent({
      actorUserId: userId,
      action: 'provider.account.revoke',
      targetType: 'provider-account',
      targetId: accountId,
      result: 'success',
      details: { pluginId: existing.plugin_id },
    });

    const row =
      updated ??
      (await this.repositories().providerAccounts.findById(accountId, userId));
    if (!row) {
      throw new ProviderAccountError('Provider account not found', 404);
    }
    return toAccountView(row);
  }

  async deleteAccount(accountId: string, userId: string): Promise<boolean> {
    const existing = await this.repositories().providerAccounts.findById(
      accountId,
      userId
    );
    if (!existing) return false;
    const existingMeta = parseJson<ProviderAccountMetadata>(
      existing.metadata_json,
      {}
    );
    const deleted = await this.repositories().providerAccounts.delete(
      accountId,
      userId
    );
    if (deleted) {
      if (
        existingMeta.cliProfile &&
        existingMeta.cliProfile !== CODEX_CLI_FOLLOW_PROFILE
      ) {
        void cleanupProfileDir(
          existing.plugin_id,
          userId,
          existingMeta.cliProfile
        );
      }
      recordAuditEvent({
        actorUserId: userId,
        action: 'provider.account.delete',
        targetType: 'provider-account',
        targetId: accountId,
        result: 'success',
        details: { pluginId: existing.plugin_id },
      });
    }
    return deleted;
  }

  private async applyObservedWindowsToDefaultPool(
    accountId: string,
    userId: string,
    observedWindows: readonly QuotaWindow[],
    options: {
      rateLimited?: boolean;
      restrictionNote?: string | null;
      replaceCodexWindows?: boolean;
      now?: number;
    } = {}
  ): Promise<void> {
    if (observedWindows.length === 0) return;
    const now = options.now ?? Date.now();
    const pools = await this.repositories().providerQuotaPools.listByAccount(
      accountId,
      userId
    );
    const defaultPool =
      pools.find(pool => pool.pool_key === 'default') ?? pools[0];
    if (!defaultPool) return;

    const merged = parseJson<QuotaWindow[]>(
      defaultPool.windows_json,
      []
    ).filter(
      window =>
        !options.replaceCodexWindows ||
        (window.windowId !== 'codex-primary' &&
          window.windowId !== 'codex-secondary')
    );
    for (const window of observedWindows) {
      const idx = merged.findIndex(w => w.windowId === window.windowId);
      if (idx >= 0) merged[idx] = window;
      else merged.push(window);
    }
    const nextUnit: QuotaUnit = observedWindows[0]?.unit ?? defaultPool.unit;
    const restrictionNote = options.rateLimited
      ? options.restrictionNote || 'Provider rate limit active (HTTP 429)'
      : null;

    await this.repositories().providerQuotaPools.upsert({
      ...defaultPool,
      unit: nextUnit,
      source_kind: 'measured',
      status: computeQuotaPoolStatus({
        windows: merged,
        concurrencyLimit: defaultPool.concurrency_limit,
        concurrencyActive: defaultPool.concurrency_active,
        explicitStatus: options.rateLimited ? 'restricted' : undefined,
        restrictionNote,
        now,
      }),
      windows_json: JSON.stringify(merged),
      restriction_note: restrictionNote,
      updated_at: now,
    });
  }

  async upsertOAuthAccount(
    userId: string,
    input: {
      pluginId: string;
      targetAccountId?: string;
      authType?: ProviderAccountAuthType;
      displayName?: string | null;
      accessToken: string;
      refreshToken?: string;
      expiresAtMs: number | null;
      tokenUrl?: string | null;
      clientId?: string | null;
      identity?: {
        stableIdentityKey?: string | null;
        externalAccountId?: string | null;
        email?: string | null;
        subject?: string | null;
        displayName?: string | null;
        planName?: string | null;
      };
      metadata?: ProviderAccountMetadata;
      planName?: string | null;
      observedWindows?: QuotaWindow[];
      initialModels?: readonly string[];
      rateLimited?: boolean;
      successMessage?: string;
      now?: number;
    }
  ): Promise<{ account: ProviderAccountView; action: 'created' | 'updated' }> {
    const now = input.now ?? Date.now();
    const pluginId = input.pluginId.trim();
    const plugin = await this.getPluginSafe(pluginId, userId);
    const existingAccounts =
      await this.repositories().providerAccounts.listByUser(userId, pluginId);

    const stableKey = input.identity?.stableIdentityKey ?? null;
    const externalAccountId = input.identity?.externalAccountId ?? null;
    const email = input.identity?.email ?? null;
    const subject = input.identity?.subject ?? null;

    const matchedByIdentity = existingAccounts.find(account => {
      if (account.auth_type === 'local_cli') return false;
      const meta = parseJson<ProviderAccountMetadata>(
        account.metadata_json,
        {}
      );
      if (stableKey && meta.providerIdentityId) {
        return meta.providerIdentityId === stableKey;
      }
      if (externalAccountId && meta.externalAccountId === externalAccountId) {
        if (
          subject &&
          meta.providerSubject &&
          meta.providerSubject !== subject
        ) {
          return false;
        }
        return true;
      }
      if (
        email &&
        meta.providerEmail &&
        meta.providerEmail.toLowerCase() === email.toLowerCase()
      ) {
        return true;
      }
      return false;
    });

    let targetExisting: StoredProviderAccount | undefined = matchedByIdentity;
    if (!targetExisting && input.targetAccountId) {
      targetExisting = existingAccounts.find(
        account => account.id === input.targetAccountId
      );
    }

    const tokenUrl = input.tokenUrl ?? undefined;
    const clientId = input.clientId ?? undefined;
    const maskedHint = maskCredentialHint(
      input.accessToken || input.refreshToken || ''
    );
    const encryptedSecret = encodeEncryptedEnvelope({
      secret: input.accessToken,
      ...(input.refreshToken ? { refreshToken: input.refreshToken } : {}),
      ...(tokenUrl ? { tokenUrl } : {}),
      ...(clientId ? { clientId } : {}),
    });
    const fingerprints = await this.getRoutingFingerprints(
      plugin,
      pluginId,
      userId
    );
    const resolvedPlan = input.planName ?? input.identity?.planName ?? null;
    const defaultDisplayName =
      input.displayName?.trim() ||
      email ||
      input.identity?.displayName?.trim() ||
      (externalAccountId
        ? `${plugin?.name || pluginId} (${externalAccountId.slice(0, 8)})`
        : `${plugin?.name || pluginId} account`);

    const syncModelsIfPresent = async (
      accountId: string,
      defaultPoolId?: string | null
    ) => {
      const combinedModels = Array.from(
        new Set([...(input.initialModels ?? []), ...(plugin?.model_map ?? [])])
      );
      if (combinedModels.length > 0) {
        await this.syncAccountCatalog(accountId, userId, combinedModels, {
          plugin,
          defaultPoolId,
          source:
            input.initialModels && input.initialModels.length > 0
              ? 'discovered'
              : 'manifest',
          now,
        });
      }
      if (input.initialModels && input.initialModels.length > 0) {
        await this.pushDiscoveredModelsToPlugin(
          pluginId,
          combinedModels,
          userId
        );
      }
    };

    const statusMessage = input.rateLimited
      ? 'Provider rate limit active (HTTP 429)'
      : input.successMessage ||
        `Signed in via ${plugin?.name || pluginId} OAuth`;

    if (targetExisting) {
      const existingMeta = parseJson<ProviderAccountMetadata>(
        targetExisting.metadata_json,
        {}
      );
      const nextMeta = sanitizeMetadata(
        {
          ...existingMeta,
          ...input.metadata,
          externalAccountId:
            externalAccountId ?? existingMeta.externalAccountId ?? null,
          providerIdentityId:
            stableKey ?? existingMeta.providerIdentityId ?? null,
          providerEmail: email ?? existingMeta.providerEmail ?? null,
          providerSubject: subject ?? existingMeta.providerSubject ?? null,
          ...(tokenUrl ? { oauthTokenUrl: tokenUrl } : {}),
          ...(clientId ? { oauthClientId: clientId } : {}),
          cliProfile: input.metadata?.cliProfile ?? null,
        },
        maskedHint
      );

      const updated = await this.repositories().providerAccounts.update(
        targetExisting.id,
        userId,
        {
          ...(input.authType ? { auth_type: input.authType } : {}),
          plan_name: resolvedPlan ?? targetExisting.plan_name,
          status: input.rateLimited ? 'rate_limited' : 'active',
          encrypted_secret: encryptedSecret,
          routing_auth_fingerprint: fingerprints.current,
          token_expires_at: input.expiresAtMs,
          revoked_at: null,
          last_checked_at: now,
          last_check_status: input.rateLimited ? 'quota_limited' : 'ok',
          last_check_message: statusMessage,
          metadata_json: JSON.stringify(nextMeta),
          updated_at: now,
        }
      );

      if (input.observedWindows && input.observedWindows.length > 0) {
        await this.applyObservedWindowsToDefaultPool(
          targetExisting.id,
          userId,
          input.observedWindows,
          { rateLimited: input.rateLimited, now }
        );
      }

      await syncModelsIfPresent(targetExisting.id);
      await pluginActivationService.activate(pluginId, userId).catch(() => {});

      const finalRow =
        updated ??
        (await this.repositories().providerAccounts.findById(
          targetExisting.id,
          userId
        ));
      recordAuditEvent({
        actorUserId: userId,
        action: 'provider.account.oauth_login',
        targetType: 'provider-account',
        targetId: targetExisting.id,
        result: 'success',
        details: {
          pluginId,
          mode: 'updated',
          hasExternalAccountId: Boolean(externalAccountId),
        },
      });
      return {
        account: toAccountView(finalRow ?? targetExisting),
        action: 'updated',
      };
    }

    const hasActiveDefault = existingAccounts.some(
      item => item.is_default === 1 && item.status !== 'revoked'
    );
    const isDefault = !hasActiveDefault;
    const metadata = sanitizeMetadata(
      {
        ...input.metadata,
        externalAccountId,
        providerIdentityId: stableKey,
        providerEmail: email,
        providerSubject: subject,
        ...(tokenUrl ? { oauthTokenUrl: tokenUrl } : {}),
        ...(clientId ? { oauthClientId: clientId } : {}),
      },
      maskedHint
    );

    const record: StoredProviderAccount = {
      id: randomUUID(),
      user_id: userId,
      plugin_id: pluginId,
      display_name: defaultDisplayName,
      auth_type: input.authType ?? 'oauth',
      billing_kind: 'cli_subscription',
      plan_name: resolvedPlan,
      status: input.rateLimited ? 'rate_limited' : 'active',
      is_default: isDefault ? 1 : 0,
      encrypted_secret: encryptedSecret,
      routing_auth_fingerprint: fingerprints.current,
      token_expires_at: input.expiresAtMs,
      last_checked_at: now,
      last_check_status: input.rateLimited ? 'quota_limited' : 'ok',
      last_check_message: statusMessage,
      last_error_at: input.rateLimited ? now : null,
      revoked_at: null,
      metadata_json: JSON.stringify(metadata),
      created_at: now,
      updated_at: now,
    };

    await this.repositories().providerAccounts.insert(record);

    const initialWindows = input.observedWindows ?? [];
    const defaultPoolId = randomUUID();
    await this.repositories().providerQuotaPools.upsert({
      id: defaultPoolId,
      account_id: record.id,
      user_id: userId,
      plugin_id: pluginId,
      pool_key: 'default',
      display_name: `${defaultDisplayName} quota`,
      scope_kind: 'account',
      unit: initialWindows[0]?.unit ?? 'compute_units',
      source_kind: initialWindows.length > 0 ? 'measured' : 'unknown',
      concurrency_limit: null,
      concurrency_active: 0,
      status: computeQuotaPoolStatus({
        windows: initialWindows,
        concurrencyLimit: null,
        concurrencyActive: 0,
        explicitStatus: input.rateLimited ? 'restricted' : undefined,
        restrictionNote: input.rateLimited
          ? 'Provider rate limit active (HTTP 429)'
          : null,
        now,
      }),
      windows_json: JSON.stringify(initialWindows),
      restriction_note: input.rateLimited
        ? 'Provider rate limit active (HTTP 429)'
        : null,
      created_at: now,
      updated_at: now,
    });

    await syncModelsIfPresent(record.id, defaultPoolId);
    await pluginActivationService.activate(pluginId, userId).catch(() => {});

    recordAuditEvent({
      actorUserId: userId,
      action: 'provider.account.oauth_login',
      targetType: 'provider-account',
      targetId: record.id,
      result: 'success',
      details: {
        pluginId,
        mode: 'created',
        isDefault,
      },
    });

    return { account: toAccountView(record), action: 'created' };
  }

  async upsertCodexOAuthAccount(
    userId: string,
    input: {
      targetAccountId?: string;
      accessToken: string;
      refreshToken?: string;
      expiresAtMs: number | null;
      identity: CodexTokenIdentity;
      planName?: string | null;
      observedWindows?: QuotaWindow[];
      rateLimited?: boolean;
      now?: number;
    }
  ): Promise<{ account: ProviderAccountView; action: 'created' | 'updated' }> {
    return this.upsertOAuthAccount(userId, {
      pluginId: CODEX_OAUTH_PLUGIN_ID,
      targetAccountId: input.targetAccountId,
      authType: 'oauth',
      accessToken: input.accessToken,
      refreshToken: input.refreshToken,
      expiresAtMs: input.expiresAtMs,
      tokenUrl: getCodexOAuthTokenUrl(),
      clientId: CODEX_OAUTH_CLIENT_ID,
      identity: {
        stableIdentityKey: input.identity.stableIdentityKey,
        externalAccountId: input.identity.chatgptAccountId,
        email: input.identity.email,
        subject: input.identity.subject,
        displayName: input.identity.displayName,
        planName: input.identity.planName,
      },
      planName: input.planName ?? input.identity.planName,
      observedWindows: input.observedWindows,
      rateLimited: input.rateLimited,
      successMessage: 'Signed in via ChatGPT OAuth',
      now: input.now,
    });
  }

  private async pushDiscoveredModelsToPlugin(
    pluginId: string,
    models: readonly string[],
    userId: string
  ): Promise<void> {
    if (models.length === 0) return;
    try {
      const { default: pluginService } = await import('./pluginService.js');
      await pluginService.recordAccountDiscoveredModels(
        pluginId,
        Array.from(new Set(models)),
        userId
      );
    } catch (error) {
      logger.debug(
        'Skipped propagating discovered models to plugin %s:',
        pluginId,
        error
      );
    }
  }

  async configureCodexCliFollowAccount(
    userId: string,
    options: { displayName?: string; setAsDefault?: boolean } = {}
  ): Promise<ProviderAccountView> {
    const permitted = await this.isCodexCliPermitted(userId);
    if (!permitted) {
      throw new ProviderAccountError(
        'Codex CLI session access is not permitted for this account or server configuration',
        403
      );
    }
    const cliInfo = codexOAuthService.getCliSessionInfo();
    if (!cliInfo.available) {
      throw new ProviderAccountError(
        'Codex CLI sign-in was not detected on this server',
        400
      );
    }

    const now = Date.now();
    const pluginId = CODEX_OAUTH_PLUGIN_ID;
    const plugin = await this.getPluginSafe(pluginId, userId);
    const existingAccounts =
      await this.repositories().providerAccounts.listByUser(userId, pluginId);
    const existingFollow = existingAccounts.find(account => {
      if (account.auth_type !== 'local_cli') return false;
      const meta = parseJson<ProviderAccountMetadata>(
        account.metadata_json,
        {}
      );
      return meta.cliProfile === CODEX_CLI_FOLLOW_PROFILE;
    });

    const metadata = sanitizeMetadata(
      {
        cliProfile: CODEX_CLI_FOLLOW_PROFILE,
        externalAccountId: cliInfo.externalAccountId,
        providerEmail: cliInfo.email,
      },
      null
    );
    const desiredName = options.displayName?.trim() || 'Follow Codex CLI login';

    if (existingFollow) {
      const updated = await this.repositories().providerAccounts.update(
        existingFollow.id,
        userId,
        {
          display_name: desiredName,
          plan_name: cliInfo.planName,
          status: 'active',
          encrypted_secret: null,
          routing_auth_fingerprint: null,
          token_expires_at: cliInfo.expiresAtMs,
          revoked_at: null,
          metadata_json: JSON.stringify(metadata),
          updated_at: now,
        }
      );
      if (options.setAsDefault === true) {
        return this.setDefaultAccount(existingFollow.id, userId);
      }
      return toAccountView(updated ?? existingFollow);
    }

    const hasActiveDefault = existingAccounts.some(
      item => item.is_default === 1 && item.status !== 'revoked'
    );
    const isDefault =
      options.setAsDefault !== undefined
        ? Boolean(options.setAsDefault)
        : !hasActiveDefault;

    const record: StoredProviderAccount = {
      id: randomUUID(),
      user_id: userId,
      plugin_id: pluginId,
      display_name: desiredName,
      auth_type: 'local_cli',
      billing_kind: 'cli_subscription',
      plan_name: cliInfo.planName,
      status: 'active',
      is_default: isDefault ? 1 : 0,
      encrypted_secret: null,
      routing_auth_fingerprint: null,
      token_expires_at: cliInfo.expiresAtMs,
      last_checked_at: now,
      last_check_status: 'ok',
      last_check_message: 'Following server Codex CLI session',
      last_error_at: null,
      revoked_at: null,
      metadata_json: JSON.stringify(metadata),
      created_at: now,
      updated_at: now,
    };

    await this.repositories().providerAccounts.insert(record);

    const defaultPoolId = randomUUID();
    await this.repositories().providerQuotaPools.upsert({
      id: defaultPoolId,
      account_id: record.id,
      user_id: userId,
      plugin_id: pluginId,
      pool_key: 'default',
      display_name: `${desiredName} quota`,
      scope_kind: 'account',
      unit: 'compute_units',
      source_kind: 'unknown',
      concurrency_limit: null,
      concurrency_active: 0,
      status: 'unknown',
      windows_json: '[]',
      restriction_note: null,
      created_at: now,
      updated_at: now,
    });

    const seedModels = plugin?.model_map ?? [];
    if (seedModels.length > 0) {
      await this.syncAccountCatalog(record.id, userId, seedModels, {
        plugin,
        defaultPoolId,
        source: 'manifest',
        now,
      });
    }

    return toAccountView(record);
  }

  /**
   * Refreshes an account's OAuth token under a strict per-account single-flight
   * lock so concurrent runs on one account serialize without affecting siblings.
   */
  async refreshAccountToken(
    accountId: string,
    userId: string,
    options: {
      refreshHandler?: OAuthRefreshHandler;
      signal?: AbortSignal;
      now?: number;
    } = {}
  ): Promise<DecryptedSecretEnvelope> {
    const existingLock = this.refreshLocks.get(accountId);
    if (existingLock) {
      return existingLock;
    }

    const flight = (async () => {
      const row = await this.repositories().providerAccounts.findById(
        accountId,
        userId
      );
      if (!row) {
        throw new ProviderAccountAuthError('Provider account not found', 404);
      }
      if (row.status === 'revoked') {
        throw new ProviderAccountAuthError('Provider account is revoked', 401);
      }

      const envelope = decodeEncryptedEnvelope(row.encrypted_secret);
      if (!envelope?.refreshToken) {
        throw new ProviderAccountAuthError(
          'Provider account session has expired and has no refresh token',
          401
        );
      }

      const now = options.now ?? Date.now();
      const accountView = toAccountView(row);
      const isCodexPlugin = row.plugin_id === CODEX_OAUTH_PLUGIN_ID;
      const tokenUrl = isCodexPlugin
        ? getCodexOAuthTokenUrl()
        : (envelope.tokenUrl ?? accountView.metadata.oauthTokenUrl);
      const clientId =
        envelope.clientId ??
        accountView.metadata.oauthClientId ??
        (isCodexPlugin ? CODEX_OAUTH_CLIENT_ID : undefined);

      let refreshed: {
        accessToken: string;
        refreshToken?: string;
        expiresAtMs?: number;
        copilotApiEndpoint?: string;
      };
      try {
        if (options.refreshHandler) {
          refreshed = await options.refreshHandler({
            account: accountView,
            refreshToken: envelope.refreshToken,
            ...(tokenUrl ? { tokenUrl } : {}),
            ...(clientId ? { clientId } : {}),
            signal: options.signal,
          });
        } else if (row.plugin_id === GITHUB_COPILOT_PLUGIN_ID) {
          const domain =
            accountView.metadata.githubDomain || DEFAULT_GITHUB_DOMAIN;
          const copilotSession = await fetchCopilotSessionToken(
            envelope.refreshToken,
            domain,
            options.signal
          );
          refreshed = {
            accessToken: copilotSession.token,
            refreshToken: envelope.refreshToken,
            expiresAtMs: copilotSession.expiresAtMs,
            copilotApiEndpoint: copilotSession.apiEndpoint,
          };
        } else if (row.plugin_id === XAI_OAUTH_PLUGIN_ID) {
          refreshed = await refreshXaiOAuthToken(
            envelope.refreshToken,
            accountView.metadata.oauthTokenEndpoint ?? tokenUrl,
            options.signal
          );
        } else if (row.plugin_id === KIMI_OAUTH_PLUGIN_ID) {
          const { oauthHost } = resolveKimiEndpoints(
            accountView.metadata.oauthRegion,
            accountView.metadata.oauthHost,
            accountView.metadata.apiBaseUrl
          );
          const deviceId =
            accountView.metadata.deviceId || `libre-webui-${accountView.id}`;
          refreshed = await refreshKimiOAuthToken(
            envelope.refreshToken,
            oauthHost,
            deviceId,
            options.signal
          );
        } else if (tokenUrl) {
          if (!isCodexPlugin) {
            assertSafePluginEndpoint(tokenUrl, 'OAuth token endpoint');
          }
          const params = new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: envelope.refreshToken,
            ...(clientId ? { client_id: clientId } : {}),
          });
          const response = await providerRequest<{
            access_token?: string;
            refresh_token?: string;
            expires_in?: number;
          }>({
            url: tokenUrl,
            method: 'POST',
            body: params.toString(),
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeoutMs: 15_000,
            signal: options.signal,
          });
          if (!response.data?.access_token) {
            throw new ProviderAccountAuthError(
              'OAuth refresh did not return an access token',
              401
            );
          }
          refreshed = {
            accessToken: response.data.access_token,
            refreshToken: response.data.refresh_token,
            expiresAtMs:
              typeof response.data.expires_in === 'number'
                ? now + response.data.expires_in * 1000
                : undefined,
          };
        } else {
          throw new ProviderAccountAuthError(
            'Provider account token expired; please sign in again',
            401
          );
        }
      } catch (error) {
        const message = redactSensitiveError(
          error instanceof Error ? error.message : 'OAuth token refresh failed',
          [envelope.secret, envelope.refreshToken]
        );
        await this.repositories().providerAccounts.update(accountId, userId, {
          status: 'expired',
          last_checked_at: now,
          last_check_status: 'expired',
          last_check_message: message,
          last_error_at: now,
          updated_at: now,
        });
        throw error instanceof ProviderAccountError
          ? error
          : new ProviderAccountAuthError(message, 401);
      }

      const nextEnvelope: DecryptedSecretEnvelope = {
        secret: refreshed.accessToken,
        refreshToken: refreshed.refreshToken ?? envelope.refreshToken,
        ...(tokenUrl ? { tokenUrl } : {}),
        ...(clientId ? { clientId } : {}),
      };
      const encrypted = encodeEncryptedEnvelope(nextEnvelope);
      const refreshedIdentity = isCodexPlugin
        ? extractCodexTokenIdentity({
            accessToken: nextEnvelope.secret,
            fallbackAccountId: accountView.metadata.externalAccountId,
          })
        : null;
      const nextMeta = sanitizeMetadata(
        {
          ...accountView.metadata,
          ...(refreshed.copilotApiEndpoint
            ? { copilotApiEndpoint: refreshed.copilotApiEndpoint }
            : {}),
          ...(refreshedIdentity?.chatgptAccountId
            ? { externalAccountId: refreshedIdentity.chatgptAccountId }
            : {}),
          ...(refreshedIdentity?.email
            ? { providerEmail: refreshedIdentity.email }
            : {}),
        },
        maskCredentialHint(nextEnvelope.secret)
      );

      await this.repositories().providerAccounts.update(accountId, userId, {
        status: 'active',
        ...(refreshedIdentity?.planName
          ? { plan_name: refreshedIdentity.planName }
          : {}),
        encrypted_secret: encrypted,
        token_expires_at:
          refreshed.expiresAtMs ??
          refreshedIdentity?.expiresAtMs ??
          row.token_expires_at ??
          now + 3600_000,
        last_checked_at: now,
        last_check_status: 'ok',
        last_check_message: 'Token refreshed',
        metadata_json: JSON.stringify(nextMeta),
        updated_at: now,
      });

      return nextEnvelope;
    })().finally(() => {
      this.refreshLocks.delete(accountId);
    });

    this.refreshLocks.set(accountId, flight);
    return flight;
  }

  /**
   * Resolves the exact isolated account credential and quota pool for a run.
   * Returns null when the user has not configured multi-account profiles for
   * the plugin and did not request an explicit accountId (legacy path).
   */
  async resolveExecutionAccount(
    userId: string,
    plugin: Plugin,
    explicitAccountId?: string,
    options: {
      model?: string;
      think?: boolean | 'low' | 'medium' | 'high' | 'xhigh' | null;
      acquireConcurrency?: boolean;
      refreshHandler?: OAuthRefreshHandler;
      signal?: AbortSignal;
      now?: number;
    } = {}
  ): Promise<ExecutionAccountResolution | null> {
    const now = options.now ?? Date.now();
    const repo = this.repositories().providerAccounts;
    let targetRow: StoredProviderAccount | null = null;

    if (explicitAccountId) {
      targetRow = await repo.findById(explicitAccountId, userId);
      if (!targetRow || targetRow.plugin_id !== plugin.id) {
        throw new ProviderAccountError(
          `Provider account not found for plugin ${plugin.id}`,
          404
        );
      }
    } else {
      const accounts = await repo.listByUser(userId, plugin.id);
      if (accounts.length === 0) {
        return null;
      }
      targetRow =
        accounts.find(account => account.is_default === 1) ??
        accounts.find(account => account.status === 'active') ??
        accounts[0]!;
    }

    if (targetRow.status === 'revoked') {
      throw new ProviderAccountAuthError(
        `Provider account "${targetRow.display_name}" is revoked`,
        401
      );
    }
    if (targetRow.status === 'disabled') {
      throw new ProviderAccountAuthError(
        `Provider account "${targetRow.display_name}" is disabled`,
        403
      );
    }
    if (targetRow.status === 'rate_limited') {
      throw new ProviderAccountQuotaError(
        `Provider account "${targetRow.display_name}" is restricted or rate-limited; cross-account bypass is not permitted`,
        429,
        { accountId: targetRow.id }
      );
    }

    const targetMeta = parseJson<ProviderAccountMetadata>(
      targetRow.metadata_json,
      {}
    );
    const isCodexCliFollow =
      targetRow.plugin_id === CODEX_OAUTH_PLUGIN_ID &&
      targetRow.auth_type === 'local_cli' &&
      targetMeta.cliProfile === CODEX_CLI_FOLLOW_PROFILE;
    const isCliIsolated =
      Boolean(targetMeta.cliProfile) &&
      targetRow.plugin_id !== CODEBUDDY_OAUTH_PLUGIN_ID &&
      CLI_CHAT_PLUGIN_IDS.has(targetRow.plugin_id);

    let resolvedSecret: string | null = null;
    let resolvedExternalAccountId: string | null =
      targetMeta.externalAccountId ?? null;
    let resolvedEndpointOverride: string | null = null;
    let resolvedDeviceId: string | null = targetMeta.deviceId ?? null;

    if (isCodexCliFollow) {
      if (!(await this.isCodexCliPermitted(userId))) {
        throw new ProviderAccountAuthError(
          `Codex CLI access is not permitted for account "${targetRow.display_name}"`,
          403
        );
      }
      if (!codexOAuthService.isAvailable()) {
        throw new ProviderAccountAuthError(
          'Codex CLI sign-in not found on this server. Run "codex login" or sign in with a ChatGPT account.',
          401
        );
      }
      const snapshot = await codexOAuthService.getFreshSessionSnapshot(
        options.signal
      );
      resolvedSecret = snapshot.accessToken;
      resolvedExternalAccountId = snapshot.accountId ?? null;
    } else if (isCliIsolated) {
      if (targetRow.status === 'expired') {
        throw new ProviderAccountAuthError(
          `Provider account "${targetRow.display_name}" credential has expired`,
          401
        );
      }
      resolvedSecret = null;
    } else {
      let envelope: DecryptedSecretEnvelope | null = null;
      if (targetRow.encrypted_secret) {
        if (targetRow.routing_auth_fingerprint) {
          const bindings = await this.getRoutingFingerprints(
            plugin,
            plugin.id,
            userId
          );
          if (
            targetRow.routing_auth_fingerprint !== bindings.current &&
            targetRow.routing_auth_fingerprint !== bindings.previous
          ) {
            throw new ProviderAccountAuthError(
              `Credential binding for account "${targetRow.display_name}" does not match the current provider route`,
              403
            );
          }
        }
        envelope = decodeEncryptedEnvelope(targetRow.encrypted_secret);
      }

      const needsCopilotToken =
        targetRow.plugin_id === GITHUB_COPILOT_PLUGIN_ID && !envelope?.secret;
      const needsExpiryRefresh =
        targetRow.token_expires_at !== null &&
        targetRow.token_expires_at <= now + TOKEN_REFRESH_MARGIN_MS;

      if (needsCopilotToken || needsExpiryRefresh) {
        const canRefresh =
          Boolean(envelope?.refreshToken) &&
          (Boolean(options.refreshHandler) ||
            Boolean(envelope?.tokenUrl) ||
            OAUTH_ONLY_PLUGIN_IDS.has(targetRow.plugin_id));
        if (canRefresh) {
          envelope = await this.refreshAccountToken(targetRow.id, userId, {
            refreshHandler: options.refreshHandler,
            signal: options.signal,
            now,
          });
          const refreshedRow = await repo.findById(targetRow.id, userId);
          if (refreshedRow) targetRow = refreshedRow;
        } else if (
          targetRow.token_expires_at !== null &&
          targetRow.token_expires_at <= now
        ) {
          await repo.update(targetRow.id, userId, {
            status: 'expired',
            last_checked_at: now,
            last_check_status: 'expired',
            last_check_message: 'Account credential expired',
            last_error_at: now,
            updated_at: now,
          });
          throw new ProviderAccountAuthError(
            `Provider account "${targetRow.display_name}" credential has expired`,
            401
          );
        }
      } else if (targetRow.status === 'expired') {
        throw new ProviderAccountAuthError(
          `Provider account "${targetRow.display_name}" credential has expired`,
          401
        );
      }

      resolvedSecret = envelope?.secret || null;
      const effectiveMeta = parseJson<ProviderAccountMetadata>(
        targetRow.metadata_json,
        {}
      );
      if (targetRow.plugin_id === CODEX_OAUTH_PLUGIN_ID && resolvedSecret) {
        resolvedExternalAccountId =
          effectiveMeta.externalAccountId ??
          extractCodexTokenIdentity({ accessToken: resolvedSecret })
            .chatgptAccountId ??
          null;
      } else if (targetRow.plugin_id === GITHUB_COPILOT_PLUGIN_ID) {
        const copilotBase =
          effectiveMeta.copilotApiEndpoint ||
          getDefaultCopilotApiBase(effectiveMeta.githubDomain);
        resolvedEndpointOverride = `${copilotBase.replace(/\/+$/, '')}/chat/completions`;
      } else if (targetRow.plugin_id === KIMI_OAUTH_PLUGIN_ID) {
        const { apiBaseUrl } = resolveKimiEndpoints(
          effectiveMeta.oauthRegion,
          effectiveMeta.oauthHost,
          effectiveMeta.apiBaseUrl
        );
        resolvedEndpointOverride = `${apiBaseUrl}/chat/completions`;
        resolvedDeviceId =
          effectiveMeta.deviceId || `libre-webui-${targetRow.id}`;
      } else if (
        targetRow.plugin_id === XAI_OAUTH_PLUGIN_ID &&
        process.env.XAI_API_BASE_URL
      ) {
        resolvedEndpointOverride = `${getXaiApiBaseUrl()}/chat/completions`;
      }
    }

    const deployments =
      await this.repositories().providerModelDeployments.listByAccount(
        targetRow.id,
        userId
      );
    const deploymentRow = options.model
      ? (deployments.find(item => item.model_id === options.model) ?? null)
      : null;
    if (deploymentRow && deploymentRow.enabled === 0) {
      throw new ProviderAccountError(
        `Model ${options.model} is disabled on account "${targetRow.display_name}"`,
        403
      );
    }

    const deploymentView = deploymentRow
      ? toDeploymentView(deploymentRow)
      : null;
    const pools = await this.repositories().providerQuotaPools.listByAccount(
      targetRow.id,
      userId
    );
    const deploymentViews = deployments.map(toDeploymentView);

    let boundPoolId: string | null = deploymentView?.quotaPoolId ?? null;
    if (deploymentView && options.think && typeof options.think === 'string') {
      const profileMatch = deploymentView.reasoningProfiles.find(
        profile => profile.effort === options.think && profile.quotaPoolId
      );
      if (profileMatch?.quotaPoolId) {
        boundPoolId = profileMatch.quotaPoolId;
      }
    }

    let poolRow: StoredProviderQuotaPool | null =
      (boundPoolId ? pools.find(pool => pool.id === boundPoolId) : undefined) ??
      pools.find(pool => pool.pool_key === 'default') ??
      pools[0] ??
      null;

    let concurrencyAcquired = false;
    if (poolRow) {
      const initialView = toPoolView(poolRow, deploymentViews, now);
      if (initialView.status === 'restricted') {
        throw new ProviderAccountQuotaError(
          initialView.restrictionNote ||
            `Quota pool "${initialView.displayName}" is restricted by provider policy`,
          429,
          { accountId: targetRow.id, poolId: initialView.id }
        );
      }
      if (initialView.status === 'exhausted') {
        const exhaustedWindow = initialView.windows.find(window => {
          const remaining = effectiveWindowRemaining(window, now);
          return remaining !== null && remaining <= 0;
        });
        throw new ProviderAccountQuotaError(
          `Quota pool "${initialView.displayName}" is exhausted`,
          429,
          {
            accountId: targetRow.id,
            poolId: initialView.id,
            resetAt: exhaustedWindow?.resetAt ?? null,
          }
        );
      }

      if (options.acquireConcurrency && poolRow.concurrency_limit !== null) {
        const slot =
          await this.repositories().providerQuotaPools.adjustConcurrency(
            poolRow.id,
            userId,
            1,
            now
          );
        if (!slot.acquired) {
          throw new ProviderAccountQuotaError(
            `Concurrency limit (${poolRow.concurrency_limit}) reached for "${poolRow.display_name}"`,
            429,
            { accountId: targetRow.id, poolId: poolRow.id }
          );
        }
        concurrencyAcquired = true;
        if (slot.pool) poolRow = slot.pool;
      }
    }

    return {
      account: toAccountView(targetRow),
      secret: resolvedSecret,
      ...(resolvedExternalAccountId
        ? { externalAccountId: resolvedExternalAccountId }
        : {}),
      ...(resolvedEndpointOverride
        ? { endpointOverride: resolvedEndpointOverride }
        : {}),
      ...(resolvedDeviceId ? { deviceId: resolvedDeviceId } : {}),
      deployment: deploymentView,
      quotaPool: poolRow ? toPoolView(poolRow, deploymentViews, now) : null,
      concurrencyAcquired,
    };
  }

  async releaseConcurrencySlot(
    poolId: string | null | undefined,
    userId: string
  ): Promise<void> {
    if (!poolId) return;
    await this.repositories()
      .providerQuotaPools.adjustConcurrency(poolId, userId, -1, Date.now())
      .catch(error => {
        logger.warn('Failed to release concurrency slot:', error);
      });
  }

  async recordRunQuotaObservation(input: {
    userId: string;
    accountId: string;
    poolId?: string | null;
    headers?: Record<string, string | string[] | undefined>;
    httpStatus?: number;
    status: 'success' | 'error' | 'cancelled';
    totalTokens?: number;
    errorMessage?: string;
    now?: number;
  }): Promise<void> {
    const now = input.now ?? Date.now();
    const account = await this.repositories().providerAccounts.findById(
      input.accountId,
      input.userId
    );
    if (!account) return;

    const envelope = account.encrypted_secret
      ? decodeEncryptedEnvelope(account.encrypted_secret)
      : null;
    const knownSecrets = [envelope?.secret, envelope?.refreshToken];
    const redactedError = input.errorMessage
      ? redactSensitiveError(input.errorMessage, knownSecrets)
      : null;

    if (input.httpStatus === 401 || input.httpStatus === 403) {
      await this.repositories().providerAccounts.update(
        account.id,
        input.userId,
        {
          status: 'error',
          last_checked_at: now,
          last_check_status: 'auth_error',
          last_check_message: redactedError || `HTTP ${input.httpStatus}`,
          last_error_at: now,
          updated_at: now,
        }
      );
    } else if (input.httpStatus === 429) {
      await this.repositories().providerAccounts.update(
        account.id,
        input.userId,
        {
          status: 'rate_limited',
          last_checked_at: now,
          last_check_status: 'quota_limited',
          last_check_message: redactedError || 'Rate limit reached (HTTP 429)',
          last_error_at: now,
          updated_at: now,
        }
      );
    } else if (input.status === 'success' && account.status !== 'active') {
      await this.repositories().providerAccounts.update(
        account.id,
        input.userId,
        {
          status: 'active',
          last_checked_at: now,
          last_check_status: 'ok',
          last_check_message: 'Healthy',
          updated_at: now,
        }
      );
    }

    const pools = await this.repositories().providerQuotaPools.listByAccount(
      account.id,
      input.userId
    );
    const pool =
      (input.poolId
        ? pools.find(item => item.id === input.poolId)
        : undefined) ??
      pools.find(item => item.pool_key === 'default') ??
      pools[0];
    if (!pool) return;

    const existingWindows = parseJson<QuotaWindow[]>(pool.windows_json, []);
    const headerWindows = parseProviderRateLimitHeaders(input.headers, {
      now,
      httpStatus: input.httpStatus,
    });

    const mergedWindows = [...existingWindows];
    for (const measured of headerWindows) {
      const idx = mergedWindows.findIndex(
        item => item.windowId === measured.windowId
      );
      if (idx >= 0) {
        mergedWindows[idx] = measured;
      } else {
        mergedWindows.push(measured);
      }
    }

    if (input.status === 'success' && headerWindows.length === 0) {
      for (const window of mergedWindows) {
        if (window.resetAt !== null && window.resetAt <= now) {
          if (window.limit !== null) {
            window.used = 0;
            window.remaining = window.limit;
          }
          if (window.windowDurationMs !== null) {
            window.resetAt = now + window.windowDurationMs;
          }
        }
        const increment =
          window.unit === 'requests'
            ? 1
            : window.unit === 'tokens'
              ? (input.totalTokens ?? 0)
              : 0;
        if (increment > 0 && (window.used !== null || window.limit !== null)) {
          window.used = (window.used ?? 0) + increment;
          if (window.limit !== null) {
            window.remaining = Math.max(0, window.limit - window.used);
          } else if (window.remaining !== null) {
            window.remaining = Math.max(0, window.remaining - increment);
          }
          window.updatedAt = now;
        }
      }
    }

    const nextSourceKind: QuotaSourceKind =
      headerWindows.length > 0 ? 'measured' : pool.source_kind;
    const nextRestriction =
      input.httpStatus === 429
        ? redactedError || 'Rate-limited by provider (HTTP 429)'
        : pool.restriction_note;
    const nextStatus = computeQuotaPoolStatus({
      windows: mergedWindows,
      concurrencyLimit: pool.concurrency_limit,
      concurrencyActive: pool.concurrency_active,
      explicitStatus: input.httpStatus === 429 ? 'restricted' : undefined,
      restrictionNote: nextRestriction,
      now,
    });

    await this.repositories().providerQuotaPools.upsert({
      ...pool,
      source_kind: nextSourceKind,
      status: nextStatus,
      windows_json: JSON.stringify(mergedWindows),
      restriction_note: nextRestriction,
      updated_at: now,
    });
  }

  async testAccountConnection(
    accountId: string,
    userId: string,
    options: {
      probe?: (params: {
        account: ProviderAccountView;
        secret: string | null;
        plugin: Plugin | null;
      }) => Promise<{
        ok: boolean;
        httpStatus?: number;
        headers?: Record<string, string | string[] | undefined>;
        models?: string[];
        message?: string;
      }>;
      now?: number;
    } = {}
  ): Promise<ProviderAccountTestResult> {
    const now = options.now ?? Date.now();
    const row = await this.repositories().providerAccounts.findById(
      accountId,
      userId
    );
    if (!row) {
      throw new ProviderAccountError('Provider account not found', 404);
    }

    const plugin = await this.getPluginSafe(row.plugin_id, userId);
    const accountView = toAccountView(row);

    if (row.status === 'revoked') {
      return {
        account: accountView,
        ok: false,
        checkStatus: 'revoked',
        message: 'Account session has been revoked',
        observedWindows: [],
      };
    }

    const envelope = row.encrypted_secret
      ? decodeEncryptedEnvelope(row.encrypted_secret)
      : null;
    const knownSecrets: Array<string | null | undefined> = [
      envelope?.secret,
      envelope?.refreshToken,
    ];
    let activeSecret = envelope?.secret || null;
    const isCodexPlugin = row.plugin_id === CODEX_OAUTH_PLUGIN_ID;
    const isCodexCliFollow =
      isCodexPlugin &&
      row.auth_type === 'local_cli' &&
      accountView.metadata.cliProfile === CODEX_CLI_FOLLOW_PROFILE;
    let resolvedExternalAccountId =
      accountView.metadata.externalAccountId ?? null;

    const isCliManagedAccount =
      Boolean(accountView.metadata.cliProfile) &&
      row.plugin_id !== CODEBUDDY_OAUTH_PLUGIN_ID &&
      CLI_CHAT_PLUGIN_IDS.has(row.plugin_id);

    if (
      !isCodexCliFollow &&
      !isCliManagedAccount &&
      ((row.plugin_id === GITHUB_COPILOT_PLUGIN_ID &&
        !activeSecret &&
        Boolean(envelope?.refreshToken)) ||
        (row.token_expires_at !== null &&
          row.token_expires_at <= now + TOKEN_REFRESH_MARGIN_MS))
    ) {
      if (
        envelope?.refreshToken &&
        (envelope.tokenUrl || OAUTH_ONLY_PLUGIN_IDS.has(row.plugin_id))
      ) {
        try {
          const refreshed = await this.refreshAccountToken(row.id, userId, {
            now,
          });
          activeSecret = refreshed.secret || null;
          knownSecrets.push(activeSecret);
        } catch (error) {
          const updatedRow =
            await this.repositories().providerAccounts.findById(row.id, userId);
          return {
            account: updatedRow ? toAccountView(updatedRow) : accountView,
            ok: false,
            checkStatus: 'expired',
            message: redactSensitiveError(
              error instanceof Error ? error.message : 'Token expired',
              knownSecrets
            ),
            observedWindows: [],
          };
        }
      } else if (row.token_expires_at !== null && row.token_expires_at <= now) {
        const updated = await this.repositories().providerAccounts.update(
          row.id,
          userId,
          {
            status: 'expired',
            last_checked_at: now,
            last_check_status: 'expired',
            last_check_message: 'Credential expired',
            last_error_at: now,
            updated_at: now,
          }
        );
        return {
          account: updated ? toAccountView(updated) : accountView,
          ok: false,
          checkStatus: 'expired',
          message: 'Credential expired',
          observedWindows: [],
        };
      }
    }

    let ok = false;
    let checkStatus: ProviderAccountCheckStatus = 'network_error';
    let message = 'Connection test failed';
    let observedWindows: QuotaWindow[] = [];
    let replaceCodexWindows = false;
    let discoveredModels: string[] | undefined;
    let observedPlanName: string | null = null;

    try {
      if (options.probe) {
        const result = await options.probe({
          account: accountView,
          secret: activeSecret,
          plugin,
        });
        ok = result.ok;
        observedWindows = parseProviderRateLimitHeaders(result.headers, {
          now,
          httpStatus: result.httpStatus,
        });
        discoveredModels = result.models;
        if (result.ok) {
          checkStatus = 'ok';
          message = result.message || 'Connection verified';
        } else if (result.httpStatus === 401 || result.httpStatus === 403) {
          checkStatus = 'auth_error';
          message =
            result.message || `Authentication failed (${result.httpStatus})`;
        } else if (result.httpStatus === 429) {
          checkStatus = 'quota_limited';
          message = result.message || 'Rate limit reached (HTTP 429)';
        } else {
          checkStatus = 'network_error';
          message = result.message || 'Connection check failed';
        }
      } else if (isCodexPlugin) {
        if (isCodexCliFollow) {
          if (!(await this.isCodexCliPermitted(userId))) {
            checkStatus = 'auth_error';
            message = 'Codex CLI session access is not permitted';
          } else if (!codexOAuthService.isAvailable()) {
            checkStatus = 'auth_error';
            message = 'Codex CLI sign-in not found on this server';
          } else {
            const snapshot = await codexOAuthService.getFreshSessionSnapshot();
            activeSecret = snapshot.accessToken;
            resolvedExternalAccountId = snapshot.accountId ?? null;
            knownSecrets.push(activeSecret);
          }
        }

        if (activeSecret) {
          const { fetchCodexUsageSnapshot } =
            await import('./codexInteractiveOAuthService.js');
          const usage = await fetchCodexUsageSnapshot(
            activeSecret,
            resolvedExternalAccountId
          );
          observedWindows = usage.windows;
          replaceCodexWindows = usage.completeWindows === true;
          observedPlanName = usage.planName;
          if (usage.ok) {
            ok = true;
            checkStatus = 'ok';
            message = usage.message || 'Connected';
          } else if (usage.rateLimited || usage.httpStatus === 429) {
            ok = false;
            checkStatus = 'quota_limited';
            message = usage.message || 'Provider rate limit active (HTTP 429)';
          } else if (usage.httpStatus === 401 || usage.httpStatus === 403) {
            ok = false;
            checkStatus = 'auth_error';
            message =
              usage.message ||
              `Authentication rejected (HTTP ${usage.httpStatus})`;
          } else {
            ok = false;
            checkStatus = 'network_error';
            message = usage.message || 'Usage check failed';
          }
        } else if (checkStatus === 'network_error') {
          checkStatus = 'auth_error';
          message = 'No credential configured';
        }
      } else if (row.plugin_id === GITHUB_COPILOT_PLUGIN_ID) {
        const githubToken = envelope?.refreshToken || activeSecret;
        const domain =
          accountView.metadata.githubDomain || DEFAULT_GITHUB_DOMAIN;
        if (!githubToken) {
          checkStatus = 'auth_error';
          message = 'No GitHub Copilot credential configured';
        } else {
          const usage = await fetchCopilotUsageSnapshot(githubToken, domain);
          observedWindows = usage.windows;
          observedPlanName = usage.planName;
          if (usage.ok) {
            ok = true;
            checkStatus = 'ok';
            message = usage.message || 'Connected';
            const copilotApi =
              usage.apiEndpoint ||
              accountView.metadata.copilotApiEndpoint ||
              getDefaultCopilotApiBase(domain);
            if (activeSecret) {
              const listed = await fetchCopilotModels(
                activeSecret,
                copilotApi
              ).catch(() => []);
              if (listed.length > 0) {
                discoveredModels = listed;
              }
            }
          } else if (usage.rateLimited || usage.httpStatus === 429) {
            ok = false;
            checkStatus = 'quota_limited';
            message = usage.message || 'Provider rate limit active (HTTP 429)';
          } else if (usage.httpStatus === 401 || usage.httpStatus === 403) {
            ok = false;
            checkStatus = 'auth_error';
            message =
              usage.message ||
              `Authentication rejected (HTTP ${usage.httpStatus})`;
          } else {
            ok = false;
            checkStatus = 'network_error';
            message = usage.message || 'Copilot check failed';
          }
        }
      } else if (row.plugin_id === KIMI_OAUTH_PLUGIN_ID) {
        if (!activeSecret) {
          checkStatus = 'auth_error';
          message = 'No Kimi OAuth token configured';
        } else {
          const { apiBaseUrl } = resolveKimiEndpoints(
            accountView.metadata.oauthRegion,
            accountView.metadata.oauthHost,
            accountView.metadata.apiBaseUrl
          );
          const deviceId =
            accountView.metadata.deviceId || `libre-webui-${row.id}`;
          const usage = await fetchKimiUsageSnapshot(
            activeSecret,
            apiBaseUrl,
            deviceId
          );
          observedWindows = usage.windows;
          if (usage.ok) {
            ok = true;
            checkStatus = 'ok';
            message = usage.message || 'Connected';
            const listed = await fetchKimiModels(
              activeSecret,
              apiBaseUrl,
              deviceId
            ).catch(() => []);
            if (listed.length > 0) {
              discoveredModels = listed;
            }
          } else if (usage.rateLimited || usage.httpStatus === 429) {
            ok = false;
            checkStatus = 'quota_limited';
            message = usage.message || 'Provider rate limit active (HTTP 429)';
          } else if (usage.httpStatus === 401 || usage.httpStatus === 403) {
            ok = false;
            checkStatus = 'auth_error';
            message =
              usage.message ||
              `Authentication rejected (HTTP ${usage.httpStatus})`;
          } else {
            ok = false;
            checkStatus = 'network_error';
            message = usage.message || 'Kimi check failed';
          }
        }
      } else if (row.plugin_id === DEEPSEEK_OAUTH_PLUGIN_ID) {
        if (!activeSecret) {
          checkStatus = 'auth_error';
          message = 'No DeepSeek OAuth token configured';
        } else {
          const issuer =
            accountView.metadata.apiBaseUrl || getDeepSeekPlatformOrigin();
          const status = await fetchDeepSeekAccountStatus(activeSecret, issuer);
          observedWindows = status.windows;
          ok = status.ok;
          checkStatus = status.expired
            ? 'auth_error'
            : status.ok
              ? 'ok'
              : 'network_error';
          message = status.message;
        }
      } else if (row.plugin_id === CODEBUDDY_OAUTH_PLUGIN_ID) {
        if (!activeSecret) {
          checkStatus = 'auth_error';
          message = 'No CodeBuddy credential snapshot imported';
        } else {
          const status = await fetchCodebuddyQuota(activeSecret);
          observedWindows = status.windows;
          observedPlanName = status.planName;
          ok = status.ok || status.refreshPending;
          checkStatus = status.expired
            ? 'expired'
            : status.ok || status.refreshPending
              ? 'ok'
              : 'network_error';
          message = status.message;
        }
      } else if (row.plugin_id === WORKBUDDY_ACCOUNT_PLUGIN_ID) {
        ok = Boolean(activeSecret);
        checkStatus = ok ? 'ok' : 'auth_error';
        message = ok
          ? 'WorkBuddy desktop snapshot verified locally'
          : 'No WorkBuddy desktop snapshot stored';
      } else if (isCliManagedAccount) {
        const cliHealth = await cliOAuthService.checkCliAccountHealth(
          row.plugin_id,
          userId,
          accountView.metadata.cliProfile!,
          accountView.metadata.oauthRegion ?? 'global',
          accountView.metadata.externalAccountId
        );
        observedWindows = cliHealth.windows;
        if (cliHealth.planName) {
          observedPlanName = cliHealth.planName;
        }
        ok = cliHealth.ok;
        checkStatus = cliHealth.expired
          ? 'auth_error'
          : cliHealth.ok
            ? 'ok'
            : 'network_error';
        message = cliHealth.message;
      } else if (!plugin) {
        ok = Boolean(activeSecret || row.auth_type === 'local_cli');
        checkStatus = ok ? 'ok' : 'auth_error';
        message = ok
          ? 'Account credential verified locally'
          : 'No credential configured';
      } else {
        const modelsEndpoint =
          row.plugin_id === XAI_OAUTH_PLUGIN_ID && process.env.XAI_API_BASE_URL
            ? `${getXaiApiBaseUrl()}/models`
            : resolvePluginModelsEndpoint(plugin.base_url || plugin.endpoint);
        if (!modelsEndpoint) {
          ok = Boolean(activeSecret || row.auth_type === 'local_cli');
          checkStatus = ok ? 'ok' : 'auth_error';
          message = ok
            ? 'Account credential saved (provider has no discovery endpoint)'
            : 'No credential configured';
        } else {
          assertSafePluginEndpoint(modelsEndpoint, 'model discovery endpoint');
          const response = await providerRequest<{ data?: unknown }>({
            url: modelsEndpoint,
            headers: buildPluginModelDiscoveryHeaders(
              plugin,
              activeSecret,
              modelsEndpoint
            ),
            timeoutMs: CONNECTION_TEST_TIMEOUT_MS,
          });
          observedWindows = parseProviderRateLimitHeaders(response.headers, {
            now,
            httpStatus: response.status,
          });
          const rawList = Array.isArray(response.data?.data)
            ? response.data.data
            : [];
          discoveredModels = rawList
            .map(entry =>
              entry && typeof entry === 'object'
                ? (entry as { id?: unknown }).id
                : undefined
            )
            .filter(
              (id): id is string => typeof id === 'string' && id.length > 0
            );
          ok = true;
          checkStatus = 'ok';
          message =
            discoveredModels.length > 0
              ? `Connected (${discoveredModels.length} models)`
              : 'Connected';
        }
      }
    } catch (error) {
      if (isProviderHttpError(error)) {
        observedWindows = parseProviderRateLimitHeaders(
          error.response.headers,
          { now, httpStatus: error.response.status }
        );
        if (error.response.status === 401 || error.response.status === 403) {
          checkStatus = 'auth_error';
          message = `Authentication rejected (HTTP ${error.response.status})`;
        } else if (error.response.status === 429) {
          checkStatus = 'quota_limited';
          message = 'Provider rate limit active (HTTP 429)';
        } else {
          checkStatus = 'network_error';
          message = `Provider error (HTTP ${error.response.status})`;
        }
      } else if (
        isProviderTimeout(error) ||
        error instanceof ProviderNetworkError
      ) {
        checkStatus = 'network_error';
        message = error instanceof Error ? error.message : 'Network error';
      } else {
        checkStatus = 'auth_error';
        message =
          error instanceof Error ? error.message : 'Connection test failed';
      }
    }

    const safeMessage = redactSensitiveError(message, knownSecrets);
    const nextStatus: ProviderAccountStatus =
      checkStatus === 'ok'
        ? 'active'
        : checkStatus === 'quota_limited'
          ? 'rate_limited'
          : 'error';

    const updated = await this.repositories().providerAccounts.update(
      row.id,
      userId,
      {
        status: nextStatus,
        ...(observedPlanName ? { plan_name: observedPlanName } : {}),
        last_checked_at: now,
        last_check_status: checkStatus,
        last_check_message: safeMessage,
        ...(ok ? {} : { last_error_at: now }),
        updated_at: now,
      }
    );

    if (observedWindows.length > 0) {
      await this.recordRunQuotaObservation({
        userId,
        accountId: row.id,
        headers: undefined,
        httpStatus: checkStatus === 'quota_limited' ? 429 : 200,
        status: ok ? 'success' : 'error',
        now,
      });
      await this.applyObservedWindowsToDefaultPool(
        row.id,
        userId,
        observedWindows,
        {
          rateLimited: checkStatus === 'quota_limited',
          restrictionNote: checkStatus === 'quota_limited' ? safeMessage : null,
          replaceCodexWindows,
          now,
        }
      );
    }

    if (ok && discoveredModels && discoveredModels.length > 0) {
      await this.syncAccountCatalog(row.id, userId, discoveredModels, {
        plugin,
        source: 'discovered',
      });
      if (row.is_default === 1) {
        await this.pushDiscoveredModelsToPlugin(
          row.plugin_id,
          Array.from(
            new Set([...discoveredModels, ...(plugin?.model_map ?? [])])
          ),
          userId
        );
      }
    }

    return {
      account: updated ? toAccountView(updated) : accountView,
      ok,
      checkStatus,
      message: safeMessage,
      observedWindows,
      ...(discoveredModels ? { discoveredModels } : {}),
    };
  }

  /**
   * Background refresh used by the 10-minute auto-sync scheduler: verifies
   * live quotas and refreshes model deployments without failing sibling accounts.
   */
  async refreshAccountCatalogAndQuota(
    accountId: string,
    userId: string
  ): Promise<void> {
    const account = await this.repositories().providerAccounts.findById(
      accountId,
      userId
    );
    if (
      !account ||
      account.status === 'revoked' ||
      account.status === 'disabled'
    ) {
      return;
    }

    const result = await this.testAccountConnection(accountId, userId).catch(
      () => null
    );
    if (!result?.discoveredModels || result.discoveredModels.length === 0) {
      await this.syncAccountCatalog(accountId, userId, undefined, {
        source: 'manifest',
      }).catch(() => undefined);
    }
  }

  async syncAccountCatalog(
    accountId: string,
    userId: string,
    models?: readonly string[],
    options: {
      plugin?: Plugin | null;
      defaultPoolId?: string | null;
      source?: 'discovered' | 'manifest' | 'manual';
      now?: number;
    } = {}
  ): Promise<ProviderModelDeploymentView[]> {
    const account = await this.repositories().providerAccounts.findById(
      accountId,
      userId
    );
    if (!account) {
      throw new ProviderAccountError('Provider account not found', 404);
    }

    const now = options.now ?? Date.now();
    const plugin =
      options.plugin !== undefined
        ? options.plugin
        : await this.getPluginSafe(account.plugin_id, userId);

    const modelList =
      models && models.length > 0
        ? Array.from(new Set(models.map(item => item.trim()).filter(Boolean)))
        : Array.from(new Set(plugin?.model_map ?? []));

    const pools = await this.repositories().providerQuotaPools.listByAccount(
      accountId,
      userId
    );
    const defaultPoolId =
      options.defaultPoolId ??
      pools.find(pool => pool.pool_key === 'default')?.id ??
      pools[0]?.id ??
      null;

    const existingRows =
      await this.repositories().providerModelDeployments.listByAccount(
        accountId,
        userId
      );
    const existingByModelId = new Map(
      existingRows.map(item => [item.model_id, toDeploymentView(item)])
    );

    const nextRows: StoredProviderModelDeployment[] = [];
    const seenModelIds = new Set<string>();
    const source = options.source ?? 'discovered';

    for (const modelId of modelList) {
      seenModelIds.add(modelId);
      const existing = existingByModelId.get(modelId);
      const capabilities =
        existing?.capabilities ?? (plugin ? [plugin.type] : ['chat']);
      const reasoningProfiles = buildDefaultReasoningProfiles(
        plugin,
        modelId,
        existing?.reasoningProfiles
      );
      const contextLength =
        plugin?.model_context?.[modelId] ?? existing?.contextLength ?? null;

      nextRows.push({
        id: existing?.id ?? randomUUID(),
        user_id: userId,
        plugin_id: account.plugin_id,
        account_id: accountId,
        model_id: modelId,
        canonical_id: buildCanonicalDeploymentId(
          account.plugin_id,
          accountId,
          modelId
        ),
        display_name: existing?.displayName ?? modelId,
        capabilities_json: JSON.stringify(capabilities),
        reasoning_profiles_json: JSON.stringify(reasoningProfiles),
        quota_pool_id: existing?.quotaPoolId ?? defaultPoolId,
        context_length: contextLength,
        enabled: existing ? (existing.enabled ? 1 : 0) : 1,
        source: existing?.source === 'manual' ? 'manual' : source,
        created_at: existing?.createdAt ?? now,
        updated_at: now,
      });
    }

    for (const existingRow of existingRows) {
      if (
        existingRow.source === 'manual' &&
        !seenModelIds.has(existingRow.model_id)
      ) {
        nextRows.push(existingRow);
      }
    }

    await this.repositories().providerModelDeployments.replaceForAccount(
      accountId,
      userId,
      nextRows
    );
    return nextRows.map(toDeploymentView);
  }

  async getHierarchicalCatalog(
    userId: string,
    pluginId?: string
  ): Promise<HierarchicalCatalogProvider[]> {
    const [accounts, pools, deployments] = await Promise.all([
      this.repositories().providerAccounts.listByUser(userId, pluginId),
      this.repositories().providerQuotaPools.listByUser(userId, pluginId),
      this.repositories().providerModelDeployments.listByUser(userId, pluginId),
    ]);

    const pluginIds = Array.from(new Set(accounts.map(a => a.plugin_id)));
    const pluginMap = new Map<string, Plugin>();
    for (const id of pluginIds) {
      const plugin = await this.getPluginSafe(id, userId);
      if (plugin) pluginMap.set(id, plugin);
    }

    const providersMap = new Map<string, HierarchicalCatalogProvider>();
    for (const accountRow of accounts) {
      const plugin = pluginMap.get(accountRow.plugin_id);
      let providerNode = providersMap.get(accountRow.plugin_id);
      if (!providerNode) {
        providerNode = {
          pluginId: accountRow.plugin_id,
          pluginName: plugin?.name ?? accountRow.plugin_id,
          pluginType: plugin?.type ?? 'completion',
          accounts: [],
        };
        providersMap.set(accountRow.plugin_id, providerNode);
      }

      const accountDeployments = deployments
        .filter(item => item.account_id === accountRow.id)
        .map(toDeploymentView);
      const accountPools = pools
        .filter(item => item.account_id === accountRow.id)
        .map(item => toPoolView(item, accountDeployments));

      const accountNode: HierarchicalCatalogAccountNode = {
        account: toAccountView(accountRow),
        quotaPools: accountPools,
        deployments: accountDeployments,
      };
      providerNode.accounts.push(accountNode);
    }

    return Array.from(providersMap.values());
  }

  async upsertQuotaPool(
    accountId: string,
    userId: string,
    input: UpsertQuotaPoolInput
  ): Promise<ProviderQuotaPoolView> {
    const account = await this.repositories().providerAccounts.findById(
      accountId,
      userId
    );
    if (!account) {
      throw new ProviderAccountError('Provider account not found', 404);
    }

    const poolKey = input.poolKey?.trim();
    const displayName = input.displayName?.trim();
    if (!poolKey) throw new ProviderAccountError('poolKey is required', 400);
    if (!displayName) {
      throw new ProviderAccountError('displayName is required', 400);
    }
    if (!VALID_SCOPE_KINDS.includes(input.scopeKind)) {
      throw new ProviderAccountError('Invalid scopeKind', 400);
    }
    if (!VALID_UNITS.includes(input.unit)) {
      throw new ProviderAccountError('Invalid unit', 400);
    }
    if (input.sourceKind && !VALID_SOURCE_KINDS.includes(input.sourceKind)) {
      throw new ProviderAccountError('Invalid sourceKind', 400);
    }

    const now = Date.now();
    const existing = await this.repositories().providerQuotaPools.findByKey(
      accountId,
      poolKey,
      userId
    );
    const windows = (input.windows ?? []).map(w =>
      normalizeQuotaWindow(w, now)
    );
    const sourceKind: QuotaSourceKind =
      input.sourceKind ??
      (windows.some(w => w.source === 'measured')
        ? 'measured'
        : windows.some(w => w.source === 'estimated')
          ? 'estimated'
          : 'unknown');

    const concurrencyLimit =
      input.concurrencyLimit !== undefined && input.concurrencyLimit !== null
        ? Math.max(1, Math.round(input.concurrencyLimit))
        : null;
    const concurrencyActive = Math.max(
      0,
      Math.round(input.concurrencyActive ?? existing?.concurrency_active ?? 0)
    );
    const restrictionNote =
      input.restrictionNote !== undefined
        ? input.restrictionNote?.trim() || null
        : (existing?.restriction_note ?? null);

    const status = computeQuotaPoolStatus({
      windows,
      concurrencyLimit,
      concurrencyActive,
      explicitStatus: input.status,
      restrictionNote,
      now,
    });

    const record: StoredProviderQuotaPool = {
      id: existing?.id ?? input.id ?? randomUUID(),
      account_id: accountId,
      user_id: userId,
      plugin_id: account.plugin_id,
      pool_key: poolKey,
      display_name: displayName,
      scope_kind: input.scopeKind,
      unit: input.unit,
      source_kind: sourceKind,
      concurrency_limit: concurrencyLimit,
      concurrency_active: concurrencyActive,
      status,
      windows_json: JSON.stringify(windows),
      restriction_note: restrictionNote,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };

    await this.repositories().providerQuotaPools.upsert(record);
    const deployments = (
      await this.repositories().providerModelDeployments.listByAccount(
        accountId,
        userId
      )
    ).map(toDeploymentView);

    return toPoolView(record, deployments, now);
  }

  async deleteQuotaPool(
    accountId: string,
    poolId: string,
    userId: string
  ): Promise<boolean> {
    const existing = await this.repositories().providerQuotaPools.findById(
      poolId,
      userId
    );
    if (!existing || existing.account_id !== accountId) return false;
    return this.repositories().providerQuotaPools.delete(poolId, userId);
  }

  async updateDeploymentBinding(
    accountId: string,
    deploymentId: string,
    userId: string,
    input: UpdateDeploymentBindingInput
  ): Promise<ProviderModelDeploymentView> {
    const existing =
      await this.repositories().providerModelDeployments.findById(
        deploymentId,
        userId
      );
    if (!existing || existing.account_id !== accountId) {
      throw new ProviderAccountError('Model deployment not found', 404);
    }

    if (input.quotaPoolId) {
      const pool = await this.repositories().providerQuotaPools.findById(
        input.quotaPoolId,
        userId
      );
      if (!pool || pool.account_id !== accountId) {
        throw new ProviderAccountError(
          'Quota pool does not belong to this account',
          400
        );
      }
    }

    if (input.reasoningProfiles) {
      for (const profile of input.reasoningProfiles) {
        if (profile.quotaPoolId) {
          const pool = await this.repositories().providerQuotaPools.findById(
            profile.quotaPoolId,
            userId
          );
          if (!pool || pool.account_id !== accountId) {
            throw new ProviderAccountError(
              'Reasoning profile quota pool does not belong to this account',
              400
            );
          }
        }
      }
    }

    const updated: StoredProviderModelDeployment = {
      ...existing,
      ...(input.displayName?.trim()
        ? { display_name: input.displayName.trim() }
        : {}),
      ...(input.quotaPoolId !== undefined
        ? { quota_pool_id: input.quotaPoolId }
        : {}),
      ...(input.enabled !== undefined
        ? { enabled: input.enabled ? 1 : 0 }
        : {}),
      ...(input.reasoningProfiles !== undefined
        ? { reasoning_profiles_json: JSON.stringify(input.reasoningProfiles) }
        : {}),
      updated_at: Date.now(),
    };

    await this.repositories().providerModelDeployments.upsert(updated);
    return toDeploymentView(updated);
  }

  async getQuotaDashboard(
    userId: string,
    filters: {
      pluginId?: string;
      accountId?: string;
      billingKind?: ProviderAccountBillingKind;
    } = {},
    now = Date.now()
  ): Promise<QuotaDashboardData> {
    const [accounts, poolRows, deploymentRows] = await Promise.all([
      this.repositories().providerAccounts.listByUser(userId, filters.pluginId),
      this.repositories().providerQuotaPools.listByUser(
        userId,
        filters.pluginId
      ),
      this.repositories().providerModelDeployments.listByUser(
        userId,
        filters.pluginId
      ),
    ]);

    const accountMap = new Map(accounts.map(a => [a.id, toAccountView(a)]));
    const pluginIds = Array.from(new Set(accounts.map(a => a.plugin_id)));
    const pluginNames = new Map<string, string>();
    for (const id of pluginIds) {
      const plugin = await this.getPluginSafe(id, userId);
      pluginNames.set(id, plugin?.name ?? id);
    }

    const deployments = deploymentRows.map(toDeploymentView);
    const filteredPools = poolRows
      .filter(pool => {
        if (filters.accountId && pool.account_id !== filters.accountId) {
          return false;
        }
        const account = accountMap.get(pool.account_id);
        if (!account) return false;
        if (
          filters.billingKind &&
          account.billingKind !== filters.billingKind
        ) {
          return false;
        }
        return true;
      })
      .map(row => toPoolView(row, deployments, now));

    const items = filteredPools.map(pool => {
      const account = accountMap.get(pool.accountId)!;
      return {
        pool,
        accountName: account.displayName,
        accountStatus: account.status,
        billingKind: account.billingKind,
        authType: account.authType,
        planName: account.planName,
        pluginName: pluginNames.get(account.pluginId) ?? account.pluginId,
        tokenExpiresAt: account.tokenExpiresAt,
      };
    });

    const expiringAccounts = Array.from(accountMap.values()).filter(
      account =>
        account.status !== 'revoked' &&
        account.status !== 'disabled' &&
        account.tokenExpiresAt !== null &&
        account.tokenExpiresAt <= now + DEFAULT_EXPIRY_WARNING_MS
    );

    const summary = summarizeQuotaDashboard(
      filteredPools,
      expiringAccounts,
      now
    );

    return {
      generatedAt: now,
      summary,
      pools: items,
      expiringAccounts,
    };
  }

  /**
   * Scans accounts with imminent or past token expiry and emits deduplicated
   * inbox notifications per expiry timestamp.
   */
  async checkExpiringAccounts(
    now = Date.now(),
    warningHorizonMs = DEFAULT_EXPIRY_WARNING_MS
  ): Promise<{ warned: number; expired: number }> {
    const candidates = await this.repositories().providerAccounts.listExpiring(
      now + warningHorizonMs
    );
    let warned = 0;
    let expired = 0;

    for (const row of candidates) {
      if (row.token_expires_at === null) continue;
      const isExpired = row.token_expires_at <= now;
      if (isExpired && row.status !== 'expired') {
        await this.repositories().providerAccounts.update(row.id, row.user_id, {
          status: 'expired',
          last_checked_at: now,
          last_check_status: 'expired',
          last_check_message: 'Credential expired',
          last_error_at: now,
          updated_at: now,
        });
      }

      const sourceKey = isExpired
        ? `provider-account-expired:${row.id}:${row.token_expires_at}`
        : `provider-account-expiring:${row.id}:${row.token_expires_at}`;
      const title = isExpired
        ? `Provider account "${row.display_name}" credential expired`
        : `Provider account "${row.display_name}" credential expires soon`;
      const body = isExpired
        ? `Reconnect or rotate the credential for ${row.plugin_id} (${row.display_name}).`
        : `Credential for ${row.plugin_id} (${row.display_name}) expires at ${new Date(row.token_expires_at).toISOString()}.`;

      const published = await notificationService.publish({
        userId: row.user_id,
        type: 'system',
        title,
        body,
        href: '/settings',
        sourceKey,
      });

      if (published) {
        if (isExpired) expired += 1;
        else warned += 1;
      }
    }

    return { warned, expired };
  }

  async deleteAllUserAccounts(userId: string): Promise<number> {
    return this.repositories().providerAccounts.deleteByUser(userId);
  }

  async deleteAllPluginAccounts(pluginId: string): Promise<number> {
    return this.repositories().providerAccounts.deleteByPlugin(pluginId);
  }
}

export const providerAccountService = new ProviderAccountService();
export default providerAccountService;
