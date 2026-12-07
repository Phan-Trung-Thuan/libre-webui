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

import type {
  ApiResponse,
  CliInstallJobView,
  CodexOAuthLoginSessionView,
  CreateProviderAccountInput,
  HierarchicalCatalogProvider,
  ProviderAccountBillingKind,
  ProviderAccountTestResult,
  ProviderAccountView,
  ProviderAuthCapabilities,
  ProviderModelDeploymentView,
  ProviderQuotaPoolView,
  QuotaDashboardData,
  UpdateDeploymentBindingInput,
  UpdateProviderAccountInput,
  UpsertQuotaPoolInput,
} from '@/types';
import { api } from './client';

export const providerAccountsApi = {
  getCapabilities: (
    pluginId: string
  ): Promise<ApiResponse<ProviderAuthCapabilities>> =>
    api
      .get('/provider-accounts/capabilities', { params: { pluginId } })
      .then(response => response.data),

  startCodexOAuthLogin: (options?: {
    targetAccountId?: string;
  }): Promise<ApiResponse<CodexOAuthLoginSessionView>> =>
    api
      .post('/provider-accounts/oauth/codex/start', options ?? {})
      .then(response => response.data),

  startOAuthLogin: (
    pluginId: string,
    options?: {
      targetAccountId?: string;
      region?: 'mainland-cn' | 'global';
      githubDomain?: string;
    }
  ): Promise<ApiResponse<CodexOAuthLoginSessionView>> =>
    api
      .post(
        `/provider-accounts/oauth/${encodeURIComponent(pluginId)}/start`,
        options ?? {}
      )
      .then(response => response.data),

  getCodexOAuthSession: (
    sessionId: string
  ): Promise<ApiResponse<CodexOAuthLoginSessionView>> =>
    api
      .get(`/provider-accounts/oauth/sessions/${encodeURIComponent(sessionId)}`)
      .then(response => response.data),

  cancelCodexOAuthSession: (
    sessionId: string
  ): Promise<ApiResponse<CodexOAuthLoginSessionView>> =>
    api
      .post(
        `/provider-accounts/oauth/sessions/${encodeURIComponent(sessionId)}/cancel`
      )
      .then(response => response.data),

  submitOAuthResponse: (
    sessionId: string,
    responseText: string
  ): Promise<ApiResponse<CodexOAuthLoginSessionView>> =>
    api
      .post(
        `/provider-accounts/oauth/sessions/${encodeURIComponent(sessionId)}/submit`,
        { response: responseText }
      )
      .then(res => res.data),

  importLocalOAuthAccount: (
    pluginId: string,
    options?: { region?: 'mainland-cn' | 'global' }
  ): Promise<
    ApiResponse<{ account: ProviderAccountView; action: 'created' | 'updated' }>
  > =>
    api
      .post(
        `/provider-accounts/oauth/${encodeURIComponent(pluginId)}/import-local`,
        options ?? {}
      )
      .then(response => response.data),

  installCli: (
    pluginId: string,
    options?: { region?: 'mainland-cn' | 'global' }
  ): Promise<ApiResponse<CliInstallJobView>> =>
    api
      .post(
        `/provider-accounts/oauth/${encodeURIComponent(pluginId)}/install-cli`,
        options ?? {}
      )
      .then(response => response.data),

  getCliInstallStatus: (
    pluginId: string,
    options?: { region?: 'mainland-cn' | 'global' }
  ): Promise<
    ApiResponse<{
      job: CliInstallJobView | null;
      cliDetected: boolean;
      cliName: string | null;
      binaryPath: string | null;
    }>
  > =>
    api
      .get(
        `/provider-accounts/oauth/${encodeURIComponent(pluginId)}/install-status`,
        { params: options }
      )
      .then(response => response.data),

  configureCodexCliFollow: (options?: {
    displayName?: string;
    setAsDefault?: boolean;
  }): Promise<ApiResponse<ProviderAccountView>> =>
    api
      .post('/provider-accounts/codex-cli-follow', options ?? {})
      .then(response => response.data),

  listAccounts: (filters?: {
    pluginId?: string;
    billingKind?: ProviderAccountBillingKind;
  }): Promise<ApiResponse<ProviderAccountView[]>> =>
    api
      .get('/provider-accounts', { params: filters })
      .then(response => response.data),

  getAccount: (accountId: string): Promise<ApiResponse<ProviderAccountView>> =>
    api
      .get(`/provider-accounts/${encodeURIComponent(accountId)}`)
      .then(response => response.data),

  createAccount: (
    input: CreateProviderAccountInput
  ): Promise<ApiResponse<ProviderAccountView>> =>
    api.post('/provider-accounts', input).then(response => response.data),

  updateAccount: (
    accountId: string,
    input: UpdateProviderAccountInput
  ): Promise<ApiResponse<ProviderAccountView>> =>
    api
      .put(`/provider-accounts/${encodeURIComponent(accountId)}`, input)
      .then(response => response.data),

  setDefaultAccount: (
    accountId: string
  ): Promise<ApiResponse<ProviderAccountView>> =>
    api
      .post(`/provider-accounts/${encodeURIComponent(accountId)}/default`)
      .then(response => response.data),

  testConnection: (
    accountId: string
  ): Promise<ApiResponse<ProviderAccountTestResult>> =>
    api
      .post(`/provider-accounts/${encodeURIComponent(accountId)}/test`)
      .then(response => response.data),

  revokeAccount: (
    accountId: string
  ): Promise<ApiResponse<ProviderAccountView>> =>
    api
      .post(`/provider-accounts/${encodeURIComponent(accountId)}/revoke`)
      .then(response => response.data),

  deleteAccount: (
    accountId: string
  ): Promise<ApiResponse<{ deleted: boolean }>> =>
    api
      .delete(`/provider-accounts/${encodeURIComponent(accountId)}`)
      .then(response => response.data),

  syncCatalog: (
    accountId: string,
    options?: {
      models?: string[];
      source?: 'discovered' | 'manifest' | 'manual';
    }
  ): Promise<ApiResponse<ProviderModelDeploymentView[]>> =>
    api
      .post(
        `/provider-accounts/${encodeURIComponent(accountId)}/sync-catalog`,
        options ?? {}
      )
      .then(response => response.data),

  getHierarchicalCatalog: (
    pluginId?: string
  ): Promise<ApiResponse<HierarchicalCatalogProvider[]>> =>
    api
      .get('/provider-accounts/catalog', {
        params: pluginId ? { pluginId } : undefined,
      })
      .then(response => response.data),

  getQuotaDashboard: (filters?: {
    pluginId?: string;
    accountId?: string;
    billingKind?: ProviderAccountBillingKind;
  }): Promise<ApiResponse<QuotaDashboardData>> =>
    api
      .get('/provider-accounts/quotas', { params: filters })
      .then(response => response.data),

  upsertQuotaPool: (
    accountId: string,
    input: UpsertQuotaPoolInput
  ): Promise<ApiResponse<ProviderQuotaPoolView>> =>
    api
      .put(`/provider-accounts/${encodeURIComponent(accountId)}/quotas`, input)
      .then(response => response.data),

  deleteQuotaPool: (
    accountId: string,
    poolId: string
  ): Promise<ApiResponse<{ deleted: boolean }>> =>
    api
      .delete(
        `/provider-accounts/${encodeURIComponent(accountId)}/quotas/${encodeURIComponent(poolId)}`
      )
      .then(response => response.data),

  updateDeploymentBinding: (
    accountId: string,
    deploymentId: string,
    input: UpdateDeploymentBindingInput
  ): Promise<ApiResponse<ProviderModelDeploymentView>> =>
    api
      .put(
        `/provider-accounts/${encodeURIComponent(accountId)}/deployments/${encodeURIComponent(deploymentId)}`,
        input
      )
      .then(response => response.data),
};
