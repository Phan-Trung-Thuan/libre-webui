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
  CliInstallJobView,
  ProviderAccountBillingKind,
  ProviderAccountView,
  ProviderAuthCapabilities,
  ProviderQuotaPoolView,
  QuotaDashboardUnitTotal,
  QuotaUnit,
  QuotaWindow,
} from '@/types';

export const DEFAULT_EXPIRY_WARNING_HORIZON_MS = 24 * 60 * 60 * 1000;

export const OAUTH_PROVIDER_DISPLAY_ORDER: readonly string[] = [
  'codex-oauth',
  'claude-oauth',
  'antigravity-oauth',
  'github-copilot',
  'gemini-oauth',
  'xai-oauth',
  'kimi-oauth',
  'deepseek-oauth',
  'qoder-oauth',
  'codebuddy-oauth',
  'workbuddy-account',
];

export const OAUTH_ONLY_PLUGIN_IDS: ReadonlySet<string> = new Set(
  OAUTH_PROVIDER_DISPLAY_ORDER
);

export const BILLING_KIND_ORDER: readonly ProviderAccountBillingKind[] = [
  'cli_subscription',
  'api_usage',
  'local',
  'gateway',
];

const numberFormatter = new Intl.NumberFormat();

/**
 * Formats a quota scalar without fabricating numbers when the provider or pool
 * has not reported a value (`null`).
 */
export function formatQuotaValue(
  value: number | null | undefined,
  unit?: QuotaUnit
): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '—';
  }
  const formatted = numberFormatter.format(value);
  if (!unit) return formatted;
  return `${formatted} ${unit.replace('_', ' ')}`;
}

/** Whether a quota window measures percentage utilization (0-100%). */
export function isPercentQuotaWindow(window: QuotaWindow): boolean {
  return (
    (window.windowId.startsWith('codex-') ||
      window.windowId.startsWith('copilot-pct-') ||
      window.windowId.startsWith('kimi-pct-') ||
      window.windowId.startsWith('claude-pct-') ||
      window.windowId.startsWith('agy-pct-')) &&
    window.unit === 'compute_units' &&
    window.limit === 100
  );
}

/**
 * Formats the effective remaining allowance of a quota window (taking expired
 * reset timestamps into account when limit is known), or returns `unknownLabel`
 * when the provider has not reported remaining quota.
 */
export function formatWindowRemaining(
  window: QuotaWindow,
  unknownLabel: string,
  now = Date.now()
): string {
  const effectiveRemaining =
    window.resetAt !== null && window.resetAt <= now
      ? window.limit
      : window.remaining;
  if (
    effectiveRemaining === null ||
    effectiveRemaining === undefined ||
    !Number.isFinite(effectiveRemaining)
  ) {
    return unknownLabel;
  }
  if (isPercentQuotaWindow(window)) {
    return `${Math.round(effectiveRemaining * 10) / 10}%`;
  }
  return formatQuotaValue(effectiveRemaining, window.unit);
}

/** Formats a compact reset countdown without inventing missing reset timestamps. */
export function formatResetCountdown(
  resetAt: number | null | undefined,
  unknownLabel: string,
  now = Date.now()
): string {
  if (resetAt === null || resetAt === undefined || !Number.isFinite(resetAt)) {
    return unknownLabel;
  }
  const diffMs = Math.max(0, resetAt - now);
  if (diffMs === 0) return '0m';
  const totalMinutes = Math.max(1, Math.round(diffMs / 60_000));
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

/**
 * Computes normalized used & remaining counters from a QuotaWindow without
 * ever guessing missing limits.
 */
export function getWindowUtilizationPercent(
  window: QuotaWindow
): number | null {
  if (
    window.limit === null ||
    window.limit === undefined ||
    !Number.isFinite(window.limit) ||
    window.limit <= 0
  ) {
    return null;
  }

  let used: number | null = null;
  if (
    window.used !== null &&
    window.used !== undefined &&
    Number.isFinite(window.used)
  ) {
    used = Math.max(0, window.used);
  } else if (
    window.remaining !== null &&
    window.remaining !== undefined &&
    Number.isFinite(window.remaining)
  ) {
    used = Math.max(0, window.limit - window.remaining);
  }

  if (used === null) return null;
  return Math.min(100, Math.round((used / window.limit) * 100));
}

export interface UniquePoolSummary {
  uniquePoolCount: number;
  availableCount: number;
  nearLimitCount: number;
  exhaustedCount: number;
  restrictedCount: number;
  unknownCount: number;
  byUnit: QuotaDashboardUnitTotal[];
}

/**
 * Aggregates unique quota pools once per pool ID so shared pools bound to
 * multiple models or reasoning profiles are never double-counted.
 */
export function summarizeUniquePools(
  pools: readonly ProviderQuotaPoolView[]
): UniquePoolSummary {
  const uniquePools = new Map<string, ProviderQuotaPoolView>();
  for (const pool of pools) {
    if (!uniquePools.has(pool.id)) {
      uniquePools.set(pool.id, pool);
    }
  }

  const summary: UniquePoolSummary = {
    uniquePoolCount: uniquePools.size,
    availableCount: 0,
    nearLimitCount: 0,
    exhaustedCount: 0,
    restrictedCount: 0,
    unknownCount: 0,
    byUnit: [],
  };

  const unitTotals = new Map<
    QuotaUnit,
    {
      poolCount: number;
      knownLimitPools: number;
      unknownLimitPools: number;
      limitSum: number;
      usedSum: number;
      hasUsed: boolean;
      remainingSum: number;
      hasRemaining: boolean;
    }
  >();

  for (const pool of uniquePools.values()) {
    switch (pool.status) {
      case 'available':
        summary.availableCount += 1;
        break;
      case 'near_limit':
        summary.nearLimitCount += 1;
        break;
      case 'exhausted':
        summary.exhaustedCount += 1;
        break;
      case 'restricted':
        summary.restrictedCount += 1;
        break;
      default:
        summary.unknownCount += 1;
        break;
    }

    let bucket = unitTotals.get(pool.unit);
    if (!bucket) {
      bucket = {
        poolCount: 0,
        knownLimitPools: 0,
        unknownLimitPools: 0,
        limitSum: 0,
        usedSum: 0,
        hasUsed: false,
        remainingSum: 0,
        hasRemaining: false,
      };
      unitTotals.set(pool.unit, bucket);
    }

    bucket.poolCount += 1;
    const primaryWindow = pool.windows.find(
      window => window.limit !== null && window.limit > 0
    );
    if (primaryWindow && primaryWindow.limit !== null) {
      bucket.knownLimitPools += 1;
      bucket.limitSum += primaryWindow.limit;
      if (primaryWindow.used !== null) {
        bucket.usedSum += primaryWindow.used;
        bucket.hasUsed = true;
      }
      if (primaryWindow.remaining !== null) {
        bucket.remainingSum += primaryWindow.remaining;
        bucket.hasRemaining = true;
      } else if (primaryWindow.used !== null) {
        bucket.remainingSum += Math.max(
          0,
          primaryWindow.limit - primaryWindow.used
        );
        bucket.hasRemaining = true;
      }
    } else {
      bucket.unknownLimitPools += 1;
    }
  }

  summary.byUnit = Array.from(unitTotals.entries()).map(([unit, bucket]) => ({
    unit,
    poolCount: bucket.poolCount,
    knownLimitPools: bucket.knownLimitPools,
    unknownLimitPools: bucket.unknownLimitPools,
    totalLimit: bucket.knownLimitPools > 0 ? bucket.limitSum : null,
    totalUsed: bucket.hasUsed ? bucket.usedSum : null,
    totalRemaining: bucket.hasRemaining ? bucket.remainingSum : null,
  }));

  return summary;
}

/**
 * Separates provider accounts strictly by billing kind so CLI subscriptions
 * are never conflated with pay-as-you-go API usage or local/gateway accounts.
 */
export function groupAccountsByBillingKind(
  accounts: readonly ProviderAccountView[]
): Record<ProviderAccountBillingKind, ProviderAccountView[]> {
  const grouped: Record<ProviderAccountBillingKind, ProviderAccountView[]> = {
    cli_subscription: [],
    api_usage: [],
    local: [],
    gateway: [],
  };

  for (const account of accounts) {
    grouped[account.billingKind].push(account);
  }

  return grouped;
}

export function isAccountExpiringSoon(
  account: ProviderAccountView,
  now = Date.now(),
  horizonMs = DEFAULT_EXPIRY_WARNING_HORIZON_MS
): boolean {
  if (account.status === 'revoked' || account.status === 'disabled') {
    return false;
  }
  if (account.status === 'expired') return true;
  if (account.tokenExpiresAt === null || account.tokenExpiresAt === undefined) {
    return false;
  }
  return account.tokenExpiresAt - now <= horizonMs;
}

export interface AccountsHeaderActionState {
  showInstallCliButton: boolean;
  showActivateButton: boolean;
  cliName: string | null;
  isInstalling: boolean;
}

/**
 * Resolves whether the Settings -> Accounts detail header replaces the
 * Activate button with an Install CLI action when a CLI runtime is missing.
 */
export function resolveAccountsHeaderActionState(params: {
  pluginActive: boolean;
  capabilities: ProviderAuthCapabilities | null;
  installJob: CliInstallJobView | null;
  startingCliInstall: boolean;
}): AccountsHeaderActionState {
  const cliName = params.capabilities?.interactiveOAuth.cliName ?? null;
  const isInstalling = Boolean(
    params.startingCliInstall || params.installJob?.status === 'running'
  );
  const cliMissing = Boolean(
    cliName && params.capabilities?.interactiveOAuth.cliDetected === false
  );
  const canInstallCli = Boolean(
    cliMissing && params.capabilities?.interactiveOAuth.canInstallCli
  );

  if (isInstalling || canInstallCli) {
    return {
      showInstallCliButton: true,
      showActivateButton: params.pluginActive,
      cliName,
      isInstalling,
    };
  }

  return {
    showInstallCliButton: false,
    showActivateButton: true,
    cliName,
    isInstalling: false,
  };
}
