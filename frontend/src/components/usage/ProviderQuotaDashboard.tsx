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

import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Gauge,
  HelpCircle,
  Loader2,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui';
import type {
  ProviderAccountBillingKind,
  QuotaDashboardData,
  QuotaPoolStatus,
} from '@/types';
import { providerAccountsApi } from '@/utils/api';
import {
  formatQuotaValue,
  formatResetCountdown,
  formatWindowRemaining,
  getWindowUtilizationPercent,
  isPercentQuotaWindow,
} from '@/utils/providerQuotas';

interface ProviderQuotaDashboardProps {
  compact?: boolean;
  pluginId?: string;
}

const BILLING_FILTERS: readonly ('all' | ProviderAccountBillingKind)[] = [
  'all',
  'cli_subscription',
  'api_usage',
  'local',
  'gateway',
];

const formatDateTime = (timestamp: number): string =>
  new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(timestamp);

function PoolStatusBadge({ status }: { status: QuotaPoolStatus }) {
  const { t } = useTranslation();

  switch (status) {
    case 'available':
      return (
        <span className='inline-flex items-center gap-1 rounded-full bg-green-100 px-2 py-0.5 text-[11px] font-medium text-green-800 dark:bg-green-900/30 dark:text-green-300'>
          <CheckCircle2 className='h-3 w-3 shrink-0' aria-hidden='true' />
          {t(`quotaDashboard.poolStatus.${status}`)}
        </span>
      );
    case 'near_limit':
      return (
        <span className='inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300'>
          <AlertTriangle className='h-3 w-3 shrink-0' aria-hidden='true' />
          {t(`quotaDashboard.poolStatus.${status}`)}
        </span>
      );
    case 'exhausted':
      return (
        <span className='inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-medium text-red-800 dark:bg-red-900/30 dark:text-red-300'>
          <XCircle className='h-3 w-3 shrink-0' aria-hidden='true' />
          {t(`quotaDashboard.poolStatus.${status}`)}
        </span>
      );
    case 'restricted':
      return (
        <span className='inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-medium text-red-800 dark:bg-red-900/30 dark:text-red-300'>
          <Ban className='h-3 w-3 shrink-0' aria-hidden='true' />
          {t(`quotaDashboard.poolStatus.${status}`)}
        </span>
      );
    default:
      return (
        <span className='inline-flex items-center gap-1 rounded-full bg-gray-100 px-2 py-0.5 text-[11px] font-medium text-gray-700 dark:bg-dark-200 dark:text-gray-300'>
          <HelpCircle className='h-3 w-3 shrink-0' aria-hidden='true' />
          {t(`quotaDashboard.poolStatus.${status}`)}
        </span>
      );
  }
}

export function ProviderQuotaDashboard({
  compact = false,
  pluginId,
}: ProviderQuotaDashboardProps) {
  const { t } = useTranslation();
  const [billingFilter, setBillingFilter] = useState<
    'all' | ProviderAccountBillingKind
  >('all');
  const [data, setData] = useState<QuotaDashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchQuotaSnapshot = useCallback(async () => {
    const response = await providerAccountsApi.getQuotaDashboard({
      ...(pluginId ? { pluginId } : {}),
      ...(billingFilter !== 'all' ? { billingKind: billingFilter } : {}),
    });
    if (!response.success || !response.data) {
      throw new Error(response.error || t('quotaDashboard.loadFailed'));
    }
    return response.data;
  }, [billingFilter, pluginId, t]);

  const loadDashboard = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const snapshot = await fetchQuotaSnapshot();
      setData(snapshot);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t('quotaDashboard.loadFailed')
      );
    } finally {
      setLoading(false);
    }
  }, [fetchQuotaSnapshot, t]);

  useEffect(() => {
    let active = true;
    fetchQuotaSnapshot()
      .then(snapshot => {
        if (!active) return;
        setError(null);
        setData(snapshot);
      })
      .catch(err => {
        if (!active) return;
        setError(
          err instanceof Error ? err.message : t('quotaDashboard.loadFailed')
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fetchQuotaSnapshot, t]);

  return (
    <section
      data-testid='provider-quota-dashboard'
      className='rounded-2xl border border-gray-200/80 bg-white/80 p-4 shadow-subtle backdrop-blur-md dark:border-white/8 dark:bg-dark-100/75 sm:p-5'
    >
      <div className='flex flex-wrap items-start justify-between gap-3'>
        <div>
          <div className='flex items-center gap-2'>
            <Gauge
              className='h-4 w-4 text-primary-500 dark:text-primary-400'
              aria-hidden='true'
            />
            <h2 className='text-sm font-medium text-gray-950 dark:text-dark-950'>
              {t('quotaDashboard.title')}
            </h2>
          </div>
          <p className='mt-1 text-xs text-gray-500 dark:text-dark-500'>
            {t('quotaDashboard.subtitle')}
          </p>
        </div>

        <Button
          variant='outline'
          size='sm'
          onClick={() => void loadDashboard()}
          disabled={loading}
        >
          <RefreshCw
            className={`h-3.5 w-3.5 me-1.5 ${loading ? 'animate-spin' : ''}`}
            aria-hidden='true'
          />
          {t('quotaDashboard.refresh')}
        </Button>
      </div>

      <div
        role='group'
        aria-label={t('quotaDashboard.title')}
        className='mt-3 flex flex-wrap gap-1.5'
      >
        {BILLING_FILTERS.map(filter => {
          const active = billingFilter === filter;
          return (
            <button
              key={filter}
              type='button'
              aria-pressed={active}
              onClick={() => setBillingFilter(filter)}
              className={`rounded-full px-3 py-1 text-xs font-medium focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-primary-500 motion-safe:transition-colors ${
                active
                  ? 'bg-primary-600 text-white'
                  : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-dark-200 dark:text-gray-300 dark:hover:bg-dark-300'
              }`}
            >
              {t(`quotaDashboard.filters.${filter}`)}
            </button>
          );
        })}
      </div>

      {error && (
        <div
          role='alert'
          className='mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-800/60 dark:bg-red-950/30 dark:text-red-200'
        >
          {error}
        </div>
      )}

      {loading && !data ? (
        <div className='mt-4 flex items-center gap-2 text-xs text-gray-500 dark:text-dark-500'>
          <Loader2 className='h-4 w-4 animate-spin' aria-hidden='true' />
          {t('quotaDashboard.loading')}
        </div>
      ) : data ? (
        <div className='mt-4 space-y-4'>
          {data.expiringAccounts.length > 0 && (
            <div className='rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200'>
              <div className='flex items-center gap-2 font-medium'>
                <AlertTriangle
                  className='h-4 w-4 shrink-0'
                  aria-hidden='true'
                />
                {t('quotaDashboard.expiryAlertTitle')}
              </div>
              <ul className='mt-1.5 space-y-1'>
                {data.expiringAccounts.map(account => (
                  <li key={account.id}>
                    {t('quotaDashboard.expiryAlertBody', {
                      name: account.displayName,
                      plugin: account.pluginId,
                      status: t(`providerAccounts.statuses.${account.status}`),
                    })}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div
            className={`grid grid-cols-2 gap-3 ${
              compact ? 'sm:grid-cols-3' : 'sm:grid-cols-5'
            }`}
          >
            <div className='rounded-xl bg-gray-50 px-3 py-2.5 dark:bg-dark-200/70'>
              <div className='text-[11px] text-gray-500 dark:text-dark-500'>
                {t('quotaDashboard.summary.uniquePools')}
              </div>
              <div className='mt-1 text-xl font-semibold tabular-nums text-gray-950 dark:text-dark-950'>
                {data.summary.uniquePoolCount}
              </div>
            </div>
            <div className='rounded-xl bg-gray-50 px-3 py-2.5 dark:bg-dark-200/70'>
              <div className='text-[11px] text-gray-500 dark:text-dark-500'>
                {t('quotaDashboard.summary.available')}
              </div>
              <div className='mt-1 text-xl font-semibold tabular-nums text-green-700 dark:text-green-400'>
                {data.summary.availableCount}
              </div>
            </div>
            <div className='rounded-xl bg-gray-50 px-3 py-2.5 dark:bg-dark-200/70'>
              <div className='text-[11px] text-gray-500 dark:text-dark-500'>
                {t('quotaDashboard.summary.nearLimit')}
              </div>
              <div className='mt-1 text-xl font-semibold tabular-nums text-amber-700 dark:text-amber-400'>
                {data.summary.nearLimitCount}
              </div>
            </div>
            <div className='rounded-xl bg-gray-50 px-3 py-2.5 dark:bg-dark-200/70'>
              <div className='text-[11px] text-gray-500 dark:text-dark-500'>
                {t('quotaDashboard.summary.exhaustedOrRestricted')}
              </div>
              <div className='mt-1 text-xl font-semibold tabular-nums text-red-700 dark:text-red-400'>
                {data.summary.exhaustedCount + data.summary.restrictedCount}
              </div>
            </div>
            <div className='rounded-xl bg-gray-50 px-3 py-2.5 dark:bg-dark-200/70'>
              <div className='text-[11px] text-gray-500 dark:text-dark-500'>
                {t('quotaDashboard.summary.unknownSource')}
              </div>
              <div className='mt-1 text-xl font-semibold tabular-nums text-gray-700 dark:text-gray-300'>
                {data.summary.unknownCount}
              </div>
            </div>
          </div>

          {data.summary.byUnit.length > 0 && (
            <div className='rounded-xl border border-gray-200/80 bg-gray-50/80 p-3 dark:border-dark-300 dark:bg-dark-200/40'>
              <div className='text-xs font-medium text-gray-700 dark:text-gray-200'>
                {t('quotaDashboard.summary.unitTotals')}
              </div>
              <div className='mt-2 flex flex-wrap gap-3 text-xs text-gray-600 dark:text-gray-300'>
                {data.summary.byUnit.map(unitTotal => (
                  <div
                    key={unitTotal.unit}
                    className='rounded-md bg-white px-2.5 py-1.5 dark:bg-dark-100'
                  >
                    <span className='font-medium'>
                      {t(`providerAccounts.pools.units.${unitTotal.unit}`)}:
                    </span>{' '}
                    <span className='tabular-nums'>
                      {formatQuotaValue(unitTotal.totalRemaining)} /{' '}
                      {formatQuotaValue(unitTotal.totalLimit)}
                    </span>{' '}
                    <span className='text-[11px] text-gray-500 dark:text-gray-400'>
                      (
                      {t('quotaDashboard.summary.knownOfTotal', {
                        known: unitTotal.knownLimitPools,
                        total: unitTotal.poolCount,
                      })}
                      )
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {data.pools.length === 0 ? (
            <p className='text-xs text-gray-500 dark:text-dark-500'>
              {t('quotaDashboard.empty')}
            </p>
          ) : (
            <div className='grid grid-cols-1 gap-3 lg:grid-cols-2'>
              {data.pools.map(item => {
                const { pool } = item;
                return (
                  <article
                    key={pool.id}
                    data-testid={`quota-pool-${pool.id}`}
                    className='rounded-xl border border-gray-200/80 bg-gray-50/60 p-3.5 dark:border-dark-300 dark:bg-dark-200/40'
                  >
                    <div className='flex flex-wrap items-start justify-between gap-2'>
                      <div className='min-w-0'>
                        <div className='flex flex-wrap items-center gap-2'>
                          <h3
                            className='truncate text-sm font-medium text-gray-900 dark:text-gray-100'
                            dir='auto'
                          >
                            {pool.displayName}
                          </h3>
                          <PoolStatusBadge status={pool.status} />
                          <span className='rounded bg-gray-200/80 px-1.5 py-0.5 text-[10px] font-medium text-gray-700 dark:bg-dark-300 dark:text-gray-200'>
                            {t(`quotaDashboard.source.${pool.sourceKind}`)}
                          </span>
                        </div>
                        <p className='mt-0.5 text-xs text-gray-500 dark:text-gray-400'>
                          {item.pluginName} · {item.accountName} ·{' '}
                          {t(
                            `providerAccounts.billingGroups.${item.billingKind}`
                          )}
                        </p>
                      </div>
                      <span className='text-[11px] text-gray-500 dark:text-gray-400'>
                        {t('quotaDashboard.pool.updatedAt', {
                          time: formatDateTime(pool.updatedAt),
                        })}
                      </span>
                    </div>

                    {(pool.attachedReasoningProfileCount > 0 ||
                      pool.concurrencyLimit !== null) && (
                      <div className='mt-2 flex flex-wrap gap-2 text-[11px] text-gray-600 dark:text-gray-300'>
                        {pool.attachedReasoningProfileCount > 0 && (
                          <span>
                            {t('quotaDashboard.pool.reasoningCount', {
                              count: pool.attachedReasoningProfileCount,
                            })}
                          </span>
                        )}
                        {pool.concurrencyLimit !== null && (
                          <span>
                            {pool.attachedReasoningProfileCount > 0 ? '· ' : ''}
                            {t('quotaDashboard.pool.concurrency', {
                              active: pool.concurrencyActive,
                              limit: pool.concurrencyLimit,
                            })}
                          </span>
                        )}
                      </div>
                    )}

                    {pool.restrictionNote && (
                      <p className='mt-2 rounded bg-red-50 px-2.5 py-1.5 text-xs text-red-800 dark:bg-red-950/40 dark:text-red-200'>
                        {pool.restrictionNote}
                      </p>
                    )}

                    <div className='mt-3 space-y-2'>
                      {pool.windows.map(window => {
                        const pct = getWindowUtilizationPercent(window);
                        return (
                          <div
                            key={window.windowId}
                            className='rounded-lg bg-white p-2.5 dark:bg-dark-100'
                          >
                            <div className='flex flex-wrap items-center justify-between gap-2 text-xs'>
                              <span className='font-medium text-gray-800 dark:text-gray-200'>
                                {window.label} (
                                {t(
                                  `providerAccounts.pools.windowTypes.${window.windowType}`
                                )}
                                )
                              </span>
                              <span className='tabular-nums text-gray-600 dark:text-gray-300'>
                                {window.limit === null
                                  ? t('quotaDashboard.pool.unknownLimit')
                                  : isPercentQuotaWindow(window)
                                    ? `${Math.round((window.used ?? 0) * 10) / 10}% / 100%`
                                    : t('quotaDashboard.pool.usedOfLimit', {
                                        used: formatQuotaValue(window.used),
                                        limit: formatQuotaValue(
                                          window.limit,
                                          window.unit
                                        ),
                                      })}
                              </span>
                            </div>
                            {pct !== null && (
                              <div className='mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-dark-300'>
                                <div
                                  className={`h-full rounded-full motion-safe:transition-all ${
                                    pct >= 90
                                      ? 'bg-red-500'
                                      : pct >= 75
                                        ? 'bg-amber-500'
                                        : 'bg-primary-500'
                                  }`}
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            )}
                            <div className='mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-500 dark:text-gray-400'>
                              <span>
                                {t('quotaDashboard.pool.remainingLabel', {
                                  remaining: formatWindowRemaining(
                                    window,
                                    t('quotaDashboard.source.unknown')
                                  ),
                                })}
                              </span>
                              <span>
                                {window.resetAt
                                  ? `${t('quotaDashboard.pool.resetsAt', {
                                      time: formatDateTime(window.resetAt),
                                    })} (${formatResetCountdown(
                                      window.resetAt,
                                      t('quotaDashboard.source.unknown')
                                    )})`
                                  : t('quotaDashboard.pool.resetsAt', {
                                      time: t('quotaDashboard.source.unknown'),
                                    })}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
