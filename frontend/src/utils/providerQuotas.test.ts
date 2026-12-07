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

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  CliInstallJobView,
  ProviderAccountView,
  ProviderAuthCapabilities,
  ProviderQuotaPoolView,
  QuotaWindow,
} from '@/types';
import {
  formatQuotaValue,
  formatResetCountdown,
  formatWindowRemaining,
  getWindowUtilizationPercent,
  groupAccountsByBillingKind,
  isAccountExpiringSoon,
  isPercentQuotaWindow,
  resolveAccountsHeaderActionState,
  summarizeUniquePools,
} from './providerQuotas';

const makeWindow = (overrides: Partial<QuotaWindow> = {}): QuotaWindow => ({
  windowId: 'w1',
  label: '5h rolling',
  windowType: 'rolling',
  windowDurationMs: 5 * 60 * 60 * 1000,
  unit: 'requests',
  limit: 100,
  used: 25,
  remaining: 75,
  resetAt: null,
  source: 'measured',
  updatedAt: 1_700_000_000_000,
  ...overrides,
});

const makePool = (
  overrides: Partial<ProviderQuotaPoolView> = {}
): ProviderQuotaPoolView => ({
  id: 'pool-1',
  accountId: 'acc-1',
  userId: 'u-1',
  pluginId: 'openai',
  poolKey: 'shared-codex',
  displayName: 'Shared Codex Pool',
  scopeKind: 'shared_models',
  unit: 'requests',
  sourceKind: 'measured',
  concurrencyLimit: 4,
  concurrencyActive: 1,
  status: 'available',
  windows: [makeWindow()],
  restrictionNote: null,
  attachedDeploymentCount: 3,
  attachedDeploymentIds: ['d1', 'd2', 'd3'],
  attachedReasoningProfileCount: 2,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  ...overrides,
});

const makeAccount = (
  overrides: Partial<ProviderAccountView> = {}
): ProviderAccountView => ({
  id: 'acc-1',
  userId: 'u-1',
  pluginId: 'openai',
  displayName: 'Work Account',
  authType: 'api_key',
  billingKind: 'api_usage',
  planName: 'Pay-as-you-go',
  status: 'active',
  isDefault: true,
  hasSecret: true,
  maskedHint: 'sk...1234',
  tokenExpiresAt: null,
  lastCheckedAt: null,
  lastCheckStatus: null,
  lastCheckMessage: null,
  lastErrorAt: null,
  revokedAt: null,
  metadata: {},
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  ...overrides,
});

test('formatQuotaValue renders null/unknown without fabrication', () => {
  assert.equal(formatQuotaValue(null, 'requests'), '—');
  assert.equal(formatQuotaValue(undefined, 'tokens'), '—');
  assert.equal(formatQuotaValue(Number.NaN, 'credits'), '—');
  assert.equal(formatQuotaValue(50, 'compute_units'), '50 compute units');
});

test('getWindowUtilizationPercent handles measured, remaining-only, and unknown windows', () => {
  assert.equal(getWindowUtilizationPercent(makeWindow({ limit: null })), null);
  assert.equal(getWindowUtilizationPercent(makeWindow({ limit: 0 })), null);
  assert.equal(
    getWindowUtilizationPercent(
      makeWindow({ limit: 200, used: 50, remaining: 150 })
    ),
    25
  );
  assert.equal(
    getWindowUtilizationPercent(
      makeWindow({ limit: 100, used: null, remaining: 20 })
    ),
    80
  );
  assert.equal(
    getWindowUtilizationPercent(
      makeWindow({ limit: 100, used: null, remaining: null })
    ),
    null
  );
});

test('summarizeUniquePools never double-counts shared quota pools and keeps unknown totals null', () => {
  const shared = makePool({
    id: 'pool-shared',
    unit: 'requests',
    status: 'near_limit',
    windows: [
      makeWindow({
        windowId: '5h',
        label: '5h rolling',
        limit: 100,
        used: 85,
        remaining: 15,
      }),
      makeWindow({
        windowId: '7d',
        label: '7d fixed',
        windowType: 'fixed',
        limit: 1000,
        used: 400,
        remaining: 600,
      }),
    ],
  });
  const unknownPool = makePool({
    id: 'pool-unknown',
    unit: 'tokens',
    status: 'unknown',
    sourceKind: 'unknown',
    windows: [
      makeWindow({
        unit: 'tokens',
        limit: null,
        used: null,
        remaining: null,
        source: 'unknown',
      }),
    ],
  });

  // Duplicate references to pool-shared must be counted once.
  const summary = summarizeUniquePools([shared, shared, unknownPool]);
  assert.equal(summary.uniquePoolCount, 2);
  assert.equal(summary.nearLimitCount, 1);
  assert.equal(summary.unknownCount, 1);

  const reqTotals = summary.byUnit.find(item => item.unit === 'requests');
  assert.ok(reqTotals);
  assert.equal(reqTotals.poolCount, 1);
  assert.equal(reqTotals.totalLimit, 100);
  assert.equal(reqTotals.totalUsed, 85);
  assert.equal(reqTotals.totalRemaining, 15);

  const tokTotals = summary.byUnit.find(item => item.unit === 'tokens');
  assert.ok(tokTotals);
  assert.equal(tokTotals.unknownLimitPools, 1);
  assert.equal(tokTotals.totalLimit, null);
  assert.equal(tokTotals.totalRemaining, null);
});

test('groupAccountsByBillingKind isolates CLI subscription, API usage, local, and gateway accounts', () => {
  const grouped = groupAccountsByBillingKind([
    makeAccount({ id: 'a1', billingKind: 'cli_subscription' }),
    makeAccount({ id: 'a2', billingKind: 'api_usage' }),
    makeAccount({ id: 'a3', billingKind: 'local' }),
    makeAccount({ id: 'a4', billingKind: 'gateway' }),
  ]);

  assert.deepEqual(
    grouped.cli_subscription.map(a => a.id),
    ['a1']
  );
  assert.deepEqual(
    grouped.api_usage.map(a => a.id),
    ['a2']
  );
  assert.deepEqual(
    grouped.local.map(a => a.id),
    ['a3']
  );
  assert.deepEqual(
    grouped.gateway.map(a => a.id),
    ['a4']
  );
});

test('isAccountExpiringSoon flags expiring and expired active accounts while ignoring revoked/disabled ones', () => {
  const now = 1_700_000_000_000;
  assert.equal(
    isAccountExpiringSoon(
      makeAccount({ tokenExpiresAt: now + 60 * 60 * 1000 }),
      now
    ),
    true
  );
  assert.equal(
    isAccountExpiringSoon(
      makeAccount({ status: 'expired', tokenExpiresAt: null }),
      now
    ),
    true
  );
  assert.equal(
    isAccountExpiringSoon(
      makeAccount({ tokenExpiresAt: now + 72 * 60 * 60 * 1000 }),
      now
    ),
    false
  );
  assert.equal(
    isAccountExpiringSoon(
      makeAccount({ status: 'revoked', tokenExpiresAt: now + 60_000 }),
      now
    ),
    false
  );
});

test('formats Codex percentage quota windows, reset countdowns, and unknown values cleanly', () => {
  const now = 1_700_000_000_000;
  const codexPrimary = makeWindow({
    windowId: 'codex-primary',
    label: '5h rolling',
    unit: 'compute_units',
    limit: 100,
    used: 18,
    remaining: 82,
    resetAt: now + 90 * 60 * 1000,
  });
  const missingRemaining = makeWindow({
    windowId: 'codex-secondary',
    label: '7d rolling',
    unit: 'compute_units',
    limit: null,
    used: null,
    remaining: null,
    resetAt: null,
  });

  assert.equal(isPercentQuotaWindow(codexPrimary), true);
  assert.equal(formatWindowRemaining(codexPrimary, 'Unknown', now), '82%');
  assert.equal(
    formatResetCountdown(codexPrimary.resetAt, 'Unknown', now),
    '1h 30m'
  );

  const copilotPct = makeWindow({
    windowId: 'copilot-pct-premium',
    label: 'Premium requests',
    unit: 'compute_units',
    limit: 100,
    used: 11.5,
    remaining: 88.5,
    resetAt: null,
  });
  assert.equal(isPercentQuotaWindow(copilotPct), true);
  assert.equal(formatWindowRemaining(copilotPct, 'Unknown', now), '88.5%');

  const claudePct = makeWindow({
    windowId: 'claude-pct-5h',
    label: '5-hour session',
    unit: 'compute_units',
    limit: 100,
    used: 22,
    remaining: 78,
    resetAt: null,
  });
  assert.equal(isPercentQuotaWindow(claudePct), true);
  assert.equal(formatWindowRemaining(claudePct, 'Unknown', now), '78%');

  const agyPct = makeWindow({
    windowId: 'agy-pct-gemini-5h',
    label: 'Gemini 5h',
    unit: 'compute_units',
    limit: 100,
    used: 35,
    remaining: 65,
    resetAt: null,
  });
  assert.equal(isPercentQuotaWindow(agyPct), true);
  assert.equal(formatWindowRemaining(agyPct, 'Unknown', now), '65%');

  assert.equal(isPercentQuotaWindow(missingRemaining), false);
  assert.equal(
    formatWindowRemaining(missingRemaining, 'Chưa biết', now),
    'Chưa biết'
  );
  assert.equal(
    formatResetCountdown(missingRemaining.resetAt, 'Chưa biết', now),
    'Chưa biết'
  );
});

test('replaces Activate button with Install CLI when CLI binary is missing for admin', () => {
  const baseCaps = (
    overrides: Partial<ProviderAuthCapabilities['interactiveOAuth']> = {}
  ): ProviderAuthCapabilities => ({
    pluginId: 'antigravity-oauth',
    supportedAuthTypes: ['oauth', 'local_cli'],
    defaultBillingKind: 'cli_subscription',
    oauthFlowType: 'cli_paste',
    interactiveOAuth: {
      supported: false,
      provider: 'antigravity-oauth',
      mode: 'cli_paste',
      cliDetected: false,
      cliName: 'agy',
      canInstallCli: true,
      installable: true,
      ...overrides,
    },
    codexCliSession: {
      supported: false,
      available: false,
      permitted: false,
      activeAccount: null,
    },
  });

  // Inactive provider with missing CLI -> replaces Activate with Install agy
  const inactiveMissing = resolveAccountsHeaderActionState({
    pluginActive: false,
    capabilities: baseCaps(),
    installJob: null,
    startingCliInstall: false,
  });
  assert.deepEqual(inactiveMissing, {
    showInstallCliButton: true,
    showActivateButton: false,
    cliName: 'agy',
    isInstalling: false,
  });

  // Active provider with missing CLI -> shows Install agy alongside Deactivate
  const activeMissing = resolveAccountsHeaderActionState({
    pluginActive: true,
    capabilities: baseCaps(),
    installJob: null,
    startingCliInstall: false,
  });
  assert.deepEqual(activeMissing, {
    showInstallCliButton: true,
    showActivateButton: true,
    cliName: 'agy',
    isInstalling: false,
  });

  // Non-admin user cannot trigger install -> keeps Activate button
  const nonAdmin = resolveAccountsHeaderActionState({
    pluginActive: false,
    capabilities: baseCaps({ canInstallCli: false }),
    installJob: null,
    startingCliInstall: false,
  });
  assert.deepEqual(nonAdmin, {
    showInstallCliButton: false,
    showActivateButton: true,
    cliName: 'agy',
    isInstalling: false,
  });

  // CLI detected -> shows standard Activate / Deactivate button
  const detected = resolveAccountsHeaderActionState({
    pluginActive: false,
    capabilities: baseCaps({ supported: true, cliDetected: true }),
    installJob: null,
    startingCliInstall: false,
  });
  assert.deepEqual(detected, {
    showInstallCliButton: false,
    showActivateButton: true,
    cliName: 'agy',
    isInstalling: false,
  });

  // Installing job running -> keeps Install button active with spinner state
  const runningJob: CliInstallJobView = {
    jobId: 'job-1',
    pluginId: 'antigravity-oauth',
    cliName: 'agy',
    status: 'running',
    stage: 'downloading',
    progressPercent: 45,
    startedAt: 1,
    updatedAt: 2,
  };
  const installing = resolveAccountsHeaderActionState({
    pluginActive: false,
    capabilities: baseCaps(),
    installJob: runningJob,
    startingCliInstall: false,
  });
  assert.deepEqual(installing, {
    showInstallCliButton: true,
    showActivateButton: false,
    cliName: 'agy',
    isInstalling: true,
  });
});
